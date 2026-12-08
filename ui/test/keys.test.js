import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'

import { ariaShortcut, commandById, COMMANDS, isCommand, keyCaps, keyContext, leaveFocus, nextFocus, nextListFocus, resolveKey, shortcutHint, shortcutRows } from '../src/lib/keys.js'

const key = (name, mods = {}) => ({ key: name, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, isComposing: false, ...mods })
const on = (where, extra = {}) => ({ on: where, typing: false, overlay: false, editor: true, ...extra })
const idOf = (event, ctx) => resolveKey(event, ctx)?.id ?? null

test('J/K and H/L walk the board, and so do the arrow keys', () => {
  assert.equal(idOf(key('j'), on('card')), 'focus.down')
  assert.equal(idOf(key('ArrowDown'), on('card')), 'focus.down')
  assert.equal(idOf(key('k'), on('card')), 'focus.up')
  assert.equal(idOf(key('ArrowUp'), on('rail')), 'focus.up')
  assert.equal(idOf(key('h'), on('card')), 'focus.left')
  assert.equal(idOf(key('ArrowLeft'), on('card')), 'focus.left')
  assert.equal(idOf(key('l'), on('rail')), 'focus.right')
  assert.equal(idOf(key('ArrowRight'), on('page')), 'focus.right')
  // Caps Lock types a capital without Shift: still J.
  assert.equal(idOf(key('J'), on('card')), 'focus.down')
})

test('letters reach the board from another control on the page; arrow keys stay with that control', () => {
  assert.equal(idOf(key('j'), on('control')), 'focus.down')
  assert.equal(idOf(key('ArrowDown'), on('control')), null)
  assert.equal(idOf(key('l'), on('control')), 'focus.right')
  assert.equal(idOf(key('ArrowRight'), on('control')), null)
})

test('typing letters in a field triggers no command', () => {
  for (const letter of ['j', 'k', 'h', 'l', '?']) {
    assert.equal(idOf(key(letter, { shiftKey: letter === '?' }), on('control', { typing: true })), null, letter)
  }
  assert.equal(idOf(key('ArrowDown'), on('control', { typing: true })), null)
  assert.equal(idOf(key('Enter'), on('control', { typing: true })), null)
})

test('while a dialog or menu is open only Escape is considered, and the dialog handles it', () => {
  for (const name of ['j', 'k', 'ArrowDown', 'Enter', '?']) {
    assert.equal(idOf(key(name), on('card', { overlay: true })), null, name)
  }
  const escape = resolveKey(key('Escape'), on('control', { overlay: true, typing: true }))
  assert.equal(escape.id, 'card.close')
  assert.equal(escape.by, 'dialog')
  // The search box takes / and clears itself on Escape.
  assert.equal(resolveKey(key('/'), on('card')).by, 'search')
  assert.equal(idOf(key('/'), on('control', { typing: true })), null)
  const search = resolveKey(key('Escape'), on('control', { typing: true }))
  assert.equal(search.id, 'search.clear')
  assert.equal(search.by, 'search')
  // With nothing open, Escape on the board belongs to the spotlight, which handles it itself.
  const spotlight = resolveKey(key('Escape'), on('card'))
  assert.equal(spotlight.id, 'spotlight.clear')
  assert.equal(spotlight.by, 'spotlight')
  // The reminder form saves with Command+Enter itself; on the board it is no key of the page's.
  assert.equal(idOf(key('Enter', { metaKey: true }), on('control', { overlay: true, typing: true })), null)
  assert.equal(commandById('form.save').by, 'form')
  // The form's own handler reads its keys from the table: Command or Control with Enter.
  assert.equal(isCommand(key('Enter', { metaKey: true }), 'form.save'), true)
  assert.equal(isCommand(key('Enter', { ctrlKey: true }), 'form.save'), true)
  assert.equal(isCommand(key('Enter'), 'form.save'), false)
  assert.equal(isCommand(key('Enter', { altKey: true, metaKey: true }), 'form.save'), false)
})

test('a held modifier turns a letter off', () => {
  assert.equal(idOf(key('j', { metaKey: true }), on('card')), null)
  assert.equal(idOf(key('j', { ctrlKey: true }), on('card')), null)
  assert.equal(idOf(key('j', { altKey: true }), on('card')), null)
  assert.equal(idOf(key('J', { shiftKey: true }), on('card')), null)
  assert.equal(idOf(key('ArrowDown', { metaKey: true }), on('card')), null)
  // `?` is Shift+/ on the keyboard: Shift is how it is typed, not a modifier on it.
  assert.equal(idOf(key('?', { shiftKey: true }), on('card')), 'shortcuts.open')
  assert.equal(idOf(key('?', { shiftKey: true, metaKey: true }), on('card')), null)
})

test('nothing fires while an input method composes', () => {
  assert.equal(idOf(key('j', { isComposing: true }), on('card')), null)
  assert.equal(idOf(key('Process'), on('card')), null)
})

test('Enter opens only a focused card', () => {
  assert.equal(idOf(key('Enter'), on('card')), 'card.open')
  assert.equal(idOf(key('Enter'), on('rail')), null)
  assert.equal(idOf(key('Enter'), on('control')), null)
})

test('Option+arrow moves stay as they were: a card on an editable board, left and right only', () => {
  assert.equal(idOf(key('ArrowLeft', { altKey: true }), on('card')), 'card.moveLeft')
  assert.equal(idOf(key('ArrowRight', { altKey: true }), on('card')), 'card.moveRight')
  assert.equal(idOf(key('ArrowRight', { altKey: true, shiftKey: true }), on('card')), 'card.moveRight')
  assert.equal(idOf(key('ArrowDown', { altKey: true }), on('card')), null)
  assert.equal(idOf(key('ArrowRight', { altKey: true }), on('rail')), null)
  assert.equal(idOf(key('ArrowRight', { altKey: true }), on('card', { editor: false })), null)
  assert.equal(idOf(key('ArrowRight', { altKey: true, metaKey: true }), on('card')), null)
})

test('E marks a focused card done, Z undoes from anywhere on the board, C makes a reminder', () => {
  assert.equal(idOf(key('e'), on('card')), 'card.complete')
  assert.equal(idOf(key('e'), on('rail')), null)
  assert.equal(idOf(key('e'), on('page')), null)
  assert.equal(idOf(key('e'), on('card', { editor: false })), null)
  for (const where of ['card', 'rail', 'page', 'control']) {
    assert.equal(idOf(key('z'), on(where)), 'undo', where)
    assert.equal(idOf(key('c'), on(where)), 'card.create', where)
  }
  assert.equal(idOf(key('z'), on('card', { editor: false })), null)
  assert.equal(idOf(key('c'), on('card', { editor: false })), null)
  // Command+Z and Command+C belong to the host and the system, never to the board.
  assert.equal(idOf(key('z', { metaKey: true }), on('card')), null)
  assert.equal(idOf(key('c', { metaKey: true }), on('card')), null)
  assert.equal(idOf(key('E', { shiftKey: true }), on('card')), null)
})

test('S asks to snooze a focused card, and nowhere else', () => {
  assert.equal(idOf(key('s'), on('card')), 'card.snooze')
  // A snooze is not a move: a read-only board snoozes too.
  assert.equal(idOf(key('s'), on('card', { editor: false })), 'card.snooze')
  for (const where of ['rail', 'page', 'control']) assert.equal(idOf(key('s'), on(where)), null, where)
  assert.equal(idOf(key('s'), on('card', { overlay: true })), null)
  assert.equal(idOf(key('s'), on('control', { typing: true })), null)
  assert.equal(idOf(key('s', { metaKey: true }), on('card')), null)
  assert.equal(idOf(key('S', { shiftKey: true }), on('card')), null)
})

test('V switches between board and list from anywhere the keys walk, read-only boards too', () => {
  for (const where of ['card', 'rail', 'page', 'control']) {
    assert.equal(idOf(key('v'), on(where)), 'layout.toggle', where)
    assert.equal(idOf(key('v'), on(where, { editor: false })), 'layout.toggle', where)
  }
  // Command+V pastes and Shift+V is a capital: neither is the board's.
  assert.equal(idOf(key('v', { metaKey: true }), on('card')), null)
  assert.equal(idOf(key('v', { ctrlKey: true }), on('card')), null)
  assert.equal(idOf(key('v', { altKey: true }), on('card')), null)
  assert.equal(idOf(key('V', { shiftKey: true }), on('card')), null)
})

test('no two commands answer to the same key in the same place', () => {
  const contexts = ['card', 'rail', 'page', 'control'].flatMap(where => [on(where), on(where, { editor: false })])
  for (const combo of new Set(COMMANDS.flatMap(command => command.keys))) {
    for (const ctx of contexts) {
      const owners = COMMANDS.filter(command => command.keys.includes(combo) && !command.by && command.when(ctx, combo))
      assert.ok(owners.length <= 1, `${combo} on ${ctx.on}: ${owners.map(command => command.id)}`)
    }
  }
})

test('typing E, Z, C or V into a field, or with a dialog open, triggers nothing', () => {
  for (const letter of ['e', 'z', 'c', 'v']) {
    assert.equal(idOf(key(letter), on('control', { typing: true })), null, letter)
    assert.equal(idOf(key(letter), on('card', { overlay: true })), null, letter)
  }
})

test('the ? list shows every command with its keys, from the same table', () => {
  const rows = shortcutRows()
  assert.deepEqual(
    rows.map(row => row.id),
    COMMANDS.map(command => command.id)
  )
  assert.deepEqual(rows.find(row => row.id === 'focus.down').keys, [['J'], ['↓']])
  assert.deepEqual(rows.find(row => row.id === 'card.moveRight').keys, [['⌥', '→']])
  assert.deepEqual(rows.find(row => row.id === 'card.close').keys, [['Esc']])
  assert.deepEqual(rows.find(row => row.id === 'shortcuts.open').keys, [['?']])
  assert.deepEqual(rows.find(row => row.id === 'form.save').keys, [['⌘', 'Enter'], ['⌃', 'Enter']])
  // Mark done, undo, new reminder and search: every key this page's actions answer to.
  assert.deepEqual(rows.find(row => row.id === 'card.complete').keys, [['E']])
  assert.deepEqual(rows.find(row => row.id === 'undo').keys, [['Z']])
  assert.deepEqual(rows.find(row => row.id === 'card.snooze').keys, [['S']])
  assert.deepEqual(rows.find(row => row.id === 'card.create').keys, [['C']])
  assert.deepEqual(rows.find(row => row.id === 'search.focus').keys, [['/']])
  assert.deepEqual(rows.find(row => row.id === 'layout.toggle').keys, [['V']])
})

test('typing into the ? list narrows it by words, key names and symbols', () => {
  const ids = query => shortcutRows(query).map(row => row.id)
  assert.deepEqual(ids('move the card'), ['card.moveLeft', 'card.moveRight'])
  assert.deepEqual(ids('OPTION'), ['card.moveLeft', 'card.moveRight'])
  assert.deepEqual(ids('esc'), ['card.close', 'search.clear', 'spotlight.clear'])
  assert.deepEqual(ids('find'), ['search.focus'])
  assert.deepEqual(ids('spotlight'), ['spotlight.clear'])
  assert.deepEqual(ids('command'), ['form.save'])
  assert.deepEqual(ids('ctrl'), ['form.save'])
  assert.deepEqual(ids('Option+Right'), ['card.moveRight'])
  assert.deepEqual(ids('down'), ['focus.down'])
  assert.deepEqual(ids('enter'), ['card.open', 'form.save'])
  assert.deepEqual(ids('→'), ['focus.right', 'card.moveRight'])
  assert.deepEqual(ids('j'), ['focus.down'])
  assert.deepEqual(ids('column left'), ['focus.left'])
  assert.deepEqual(ids('forward'), ['card.moveRight'])
  assert.deepEqual(ids('  '), COMMANDS.map(command => command.id))
  assert.deepEqual(ids('done'), ['card.complete'])
  assert.deepEqual(ids('undo'), ['undo'])
  assert.deepEqual(ids('new reminder'), ['card.create'])
  assert.deepEqual(ids('z'), ['card.snooze', 'undo'])
  assert.deepEqual(ids('snooze'), ['card.snooze', 'undo'])
  assert.deepEqual(ids('list'), ['layout.toggle', 'spotlight.clear'])
  assert.deepEqual(ids('board and list'), ['layout.toggle'])
})

test('tooltips and screen readers read keys from the table', () => {
  assert.equal(shortcutHint('card.moveRight'), '⌥→')
  assert.equal(shortcutHint('card.moveLeft'), '⌥←')
  assert.equal(shortcutHint('shortcuts.open'), '?')
  assert.equal(shortcutHint('card.complete'), 'E')
  assert.equal(shortcutHint('card.create'), 'C')
  assert.equal(shortcutHint('layout.toggle'), 'V')
  assert.equal(ariaShortcut('layout.toggle'), 'v')
  assert.equal(shortcutHint('no.such'), '')
  assert.equal(ariaShortcut('card.moveRight'), 'Alt+ArrowRight')
  assert.deepEqual(keyCaps('Enter'), ['Enter'])
})

// To do 2 cards, Ready empty, In progress 3, Needs you empty, Done folded with 4.
const board = [
  { size: 2, folded: false },
  { size: 0, folded: false },
  { size: 3, folded: false },
  { size: 0, folded: false },
  { size: 4, folded: true }
]

test('down and up stay in the column and stop at its ends', () => {
  assert.deepEqual(nextFocus(board, { col: 0, row: 0 }, 'down'), { col: 0, row: 1 })
  assert.equal(nextFocus(board, { col: 0, row: 1 }, 'down'), null)
  assert.deepEqual(nextFocus(board, { col: 2, row: 2 }, 'up'), { col: 2, row: 1 })
  assert.equal(nextFocus(board, { col: 2, row: 0 }, 'up'), null)
  // A rail is one stop: nothing above or below it.
  assert.equal(nextFocus(board, { col: 4, rail: true }, 'down'), null)
})

test('left and right never land on an empty column, and keep the row where they can', () => {
  assert.deepEqual(nextFocus(board, { col: 0, row: 1 }, 'right'), { col: 2, row: 1 })
  assert.deepEqual(nextFocus(board, { col: 2, row: 2 }, 'left'), { col: 0, row: 1 })
  assert.equal(nextFocus(board, { col: 0, row: 0 }, 'left'), null)
})

test('a folded column with cards is reached through its rail; an empty one is skipped', () => {
  assert.deepEqual(nextFocus(board, { col: 2, row: 2 }, 'right'), { col: 4, rail: true })
  assert.deepEqual(nextFocus(board, { col: 4, rail: true }, 'left'), { col: 2, row: 0 })
  assert.equal(nextFocus(board, { col: 4, rail: true }, 'right'), null)
  const emptyDone = board.map((column, col) => (col === 4 ? { size: 0, folded: true } : column))
  assert.equal(nextFocus(emptyDone, { col: 2, row: 0 }, 'right'), null)
})

test('from outside the board, the first column with cards takes focus', () => {
  assert.deepEqual(nextFocus(board, null, 'down'), { col: 0, row: 0 })
  const onlyDone = [{ size: 0 }, { size: 0 }, { size: 0 }, { size: 0 }, { size: 1, folded: true }]
  assert.deepEqual(nextFocus(onlyDone, null, 'right'), { col: 4, rail: true })
  assert.equal(nextFocus([{ size: 0 }, { size: 0 }], null, 'down'), null)
})

// The list: Needs you 2 rows, In progress empty, Ready for Agent 1, To do collapsed with 3, Done
// collapsed and empty.
const list = [
  { size: 2, folded: false },
  { size: 0, folded: false },
  { size: 1, folded: false },
  { size: 3, folded: true },
  { size: 0, folded: true }
]

test('in the list, down and up walk every row in order, across sections, and stop at the ends', () => {
  assert.deepEqual(nextListFocus(list, { col: 0, row: 0 }, 'down'), { col: 0, row: 1 })
  assert.deepEqual(nextListFocus(list, { col: 0, row: 1 }, 'down'), { col: 2, row: 0 })
  assert.deepEqual(nextListFocus(list, { col: 2, row: 0 }, 'down'), { col: 3, rail: true })
  assert.equal(nextListFocus(list, { col: 3, rail: true }, 'down'), null)
  assert.deepEqual(nextListFocus(list, { col: 3, rail: true }, 'up'), { col: 2, row: 0 })
  assert.deepEqual(nextListFocus(list, { col: 2, row: 0 }, 'up'), { col: 0, row: 1 })
  assert.equal(nextListFocus(list, { col: 0, row: 0 }, 'up'), null)
})

test('in the list, left and right jump to the first stop of the section before or after', () => {
  assert.deepEqual(nextListFocus(list, { col: 0, row: 1 }, 'right'), { col: 2, row: 0 })
  assert.deepEqual(nextListFocus(list, { col: 2, row: 0 }, 'right'), { col: 3, rail: true })
  assert.equal(nextListFocus(list, { col: 3, rail: true }, 'right'), null)
  assert.deepEqual(nextListFocus(list, { col: 3, rail: true }, 'left'), { col: 2, row: 0 })
  assert.deepEqual(nextListFocus(list, { col: 2, row: 0 }, 'left'), { col: 0, row: 0 })
  assert.equal(nextListFocus(list, { col: 0, row: 1 }, 'left'), null)
})

test('from an open header, down enters its rows and up leaves for the section above', () => {
  assert.deepEqual(nextListFocus(list, { col: 0, head: true }, 'down'), { col: 0, row: 0 })
  assert.equal(nextListFocus(list, { col: 0, head: true }, 'up'), null)
  // An empty open section's header: down goes on to the next section with rows.
  assert.deepEqual(nextListFocus(list, { col: 1, head: true }, 'down'), { col: 2, row: 0 })
  assert.deepEqual(nextListFocus(list, { col: 2, head: true }, 'up'), { col: 0, row: 1 })
  // A collapsed header with nothing under it walks from where it sits.
  assert.deepEqual(nextListFocus(list, { col: 4, rail: true }, 'up'), { col: 3, rail: true })
})

test('from outside the list, the first row or collapsed header takes focus', () => {
  assert.deepEqual(nextListFocus(list, null, 'down'), { col: 0, row: 0 })
  assert.deepEqual(nextListFocus([{ size: 0 }, { size: 2, folded: true }], null, 'up'), { col: 1, rail: true })
  assert.equal(nextListFocus([{ size: 0 }, { size: 0, folded: true }], null, 'down'), null)
})

test('a card marked done hands focus to the card that takes its place, else the one above', () => {
  assert.deepEqual(leaveFocus(board, { col: 2, row: 0 }), { col: 2, row: 1 })
  assert.deepEqual(leaveFocus(board, { col: 2, row: 1 }), { col: 2, row: 2 })
  assert.deepEqual(leaveFocus(board, { col: 2, row: 2 }), { col: 2, row: 1 })
  assert.deepEqual(leaveFocus(board, { col: 0, row: 1 }), { col: 0, row: 0 })
})

test('the last card in a column hands focus to the nearest column with cards, right first', () => {
  const single = [{ size: 1 }, { size: 0 }, { size: 2 }, { size: 0 }, { size: 4, folded: true }]
  assert.deepEqual(leaveFocus(single, { col: 0, row: 0 }), { col: 2, row: 0 })
  const lastBefore = [{ size: 2 }, { size: 0 }, { size: 1 }, { size: 0 }, { size: 0, folded: true }]
  assert.deepEqual(leaveFocus(lastBefore, { col: 2, row: 0 }), { col: 0, row: 0 })
  // Only Done is left, folded: its rail.
  const doneOnly = [{ size: 1 }, { size: 0 }, { size: 0 }, { size: 0 }, { size: 3, folded: true }]
  assert.deepEqual(leaveFocus(doneOnly, { col: 0, row: 0 }), { col: 4, rail: true })
  assert.equal(leaveFocus([{ size: 1 }, { size: 0 }], { col: 0, row: 0 }), null)
  assert.equal(leaveFocus(board, { col: 4, rail: true }), null)
  assert.equal(leaveFocus(board, null), null)
})

test('in the list, a row marked done hands focus to the row below, across sections, else the one above', () => {
  assert.deepEqual(leaveFocus(list, { col: 0, row: 0 }, nextListFocus), { col: 0, row: 1 })
  // The last row of a section: the next section's first row, not the same row in the next column.
  assert.deepEqual(leaveFocus(list, { col: 0, row: 1 }, nextListFocus), { col: 2, row: 0 })
  // The last row of all: the one above.
  const tail = [{ size: 2, folded: false }, { size: 0, folded: true }]
  assert.deepEqual(leaveFocus(tail, { col: 0, row: 1 }, nextListFocus), { col: 0, row: 0 })
  assert.equal(leaveFocus([{ size: 1, folded: false }], { col: 0, row: 0 }, nextListFocus), null)
  assert.equal(leaveFocus(list, { col: 0, head: true }, nextListFocus), null)
})

const page = () =>
  new JSDOM(`<body><div class="rk-page" tabindex="-1">
    <header><button id="refresh">Refresh</button><input id="search"><div id="note" contenteditable="true"></div></header>
    <div class="rk-board"><button data-rk-card="" id="card"><span id="title">Prepare slides</span></button><button data-rk-rail="" id="rail">Done</button></div>
    <div class="rk-list"><button data-rk-head="" id="head">To do</button></div>
  </div></body>`).window.document

test('the page reads what focus is on from the element the key went down on', () => {
  const doc = page()
  const root = doc.querySelector('.rk-page')
  assert.equal(keyContext(doc.getElementById('title'), root).on, 'card')
  assert.equal(keyContext(doc.getElementById('rail'), root).on, 'rail')
  // An open list section's header walks like a collapsed one: arrows too, not only letters.
  assert.equal(keyContext(doc.getElementById('head'), root).on, 'rail')
  assert.equal(keyContext(root, root).on, 'page')
  assert.equal(keyContext(doc.getElementById('refresh'), root).on, 'control')
  assert.equal(keyContext(doc.getElementById('search'), root).typing, true)
  assert.equal(keyContext(doc.getElementById('refresh'), root).typing, false)
  assert.equal(keyContext(doc.getElementById('card'), root, { editor: true }).editor, true)
})

test('an open dialog or menu anywhere counts as open; a closing one and a tooltip do not', () => {
  const doc = page()
  const root = doc.querySelector('.rk-page')
  const card = doc.getElementById('card')
  assert.equal(keyContext(card, root).overlay, false)
  const tip = doc.createElement('div')
  tip.innerHTML = '<div data-radix-popper-content-wrapper=""><div role="tooltip">Unfold Done</div></div>'
  doc.body.append(tip)
  assert.equal(keyContext(card, root).overlay, false)
  const menu = doc.createElement('div')
  menu.setAttribute('role', 'menu')
  menu.setAttribute('data-state', 'open')
  doc.body.append(menu)
  assert.equal(keyContext(card, root).overlay, true)
  menu.setAttribute('data-state', 'closed')
  assert.equal(keyContext(card, root).overlay, false)
  const dialog = doc.createElement('div')
  dialog.setAttribute('role', 'dialog')
  dialog.innerHTML = '<textarea></textarea>'
  doc.body.append(dialog)
  const ctx = keyContext(dialog.querySelector('textarea'), root)
  assert.equal(ctx.overlay, true)
  assert.equal(ctx.typing, true)
})
