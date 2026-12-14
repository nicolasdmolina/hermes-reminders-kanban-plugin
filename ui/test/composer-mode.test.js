// The composer's mode table and its key decisions (ticket 05).
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { keyAction, sentBefore } from '../src/lib/composer-keys.js'
import { COMPOSER_MODES, composerMode, queueButton, roundButton, steerableText, steerButton } from '../src/lib/composer-mode.js'
import { KEEPS_ESCAPE, keepsEscape, ownsEscape } from '../src/lib/keeps-escape.js'

test('every task state has one mode, and a state with no box has none', () => {
  assert.equal(composerMode({ say: true }), 'working')
  assert.equal(composerMode({ say: true, editing: true }), 'editing')
  assert.equal(composerMode({ input: 'reply', state: 'question' }), 'question')
  assert.equal(composerMode({ input: 'review', state: 'result' }), 'result')
  // A question or result keeps its own box whatever else is offered.
  assert.equal(composerMode({ input: 'reply', say: true, editing: true }), 'question')
  // No `say`, no box: a task Hermes has not started, a stopped, failed, done or paused one.
  assert.equal(composerMode({ say: false }), null)
  assert.equal(composerMode(), null)
})

// The table's own words. What a send really does in each mode is checked where it runs
// (composer-dispatch.test.js), never from these strings.
test('the table says what the box, Enter and the round button are in each mode', () => {
  const row = mode => [COMPOSER_MODES[mode].placeholder, COMPOSER_MODES[mode].enter, COMPOSER_MODES[mode].empty, COMPOSER_MODES[mode].idle]
  assert.deepEqual(row('working'), ['Message Hermes', 'queue', 'steer', 'stop'])
  assert.deepEqual(row('editing'), ['Message Hermes', 'save', null, 'send'])
  assert.deepEqual(row('question'), ['Reply to Hermes', 'reply', null, 'send'])
  assert.deepEqual(row('result'), ['Ask for changes', 'changes', null, 'send'])
  assert.deepEqual(Object.keys(COMPOSER_MODES).sort(), ['editing', 'question', 'result', 'working'])
})

test('the round button is Stop only with an empty box, while with Hermes, where Stop is offered', () => {
  assert.equal(roundButton('working', { empty: true, canStop: true }), 'stop')
  assert.equal(roundButton('working', { empty: false, canStop: true }), 'send')
  // The browser page of a task whose Stop is not offered keeps the arrow.
  assert.equal(roundButton('working', { empty: true, canStop: false }), 'send')
  for (const mode of ['editing', 'question', 'result', null]) assert.equal(roundButton(mode, { empty: true, canStop: true }), 'send')
})

// Ticket 06: the regular chat's Steer button beside the round one. It sends the typed words into
// the running turn; the round button, Enter and Cmd/Ctrl+Enter keep queueing.
test('Steer shows only while a turn runs, with text, in the working box', () => {
  const table = []
  for (const mode of ['working', 'editing', 'question', 'result', null]) {
    for (const empty of [true, false]) {
      for (const running of [true, false]) if (steerButton(mode, { empty, running })) table.push([mode, empty, running])
    }
  }
  assert.deepEqual(table, [['working', false, true]])
  assert.deepEqual(Object.fromEntries(Object.entries(COMPOSER_MODES).map(([mode, row]) => [mode, row.beside])), { working: 'steer', editing: null, question: null, result: null })
  // Text in the box with no turn named keeps the round button the arrow, which queues.
  assert.equal(roundButton('working', { empty: false, canStop: true }), 'send')
  assert.equal(COMPOSER_MODES.working.enter, 'queue')
  // A slash command is never steered (Desktop's isSteerableText).
  assert.equal(steerButton('working', { empty: false, running: true, steerable: false }), false)
})

// Ticket 09: while a turn runs, Desktop's default busy row is [Steer] [Queue] [Redirect]. The
// round button redirects only by its click; Enter and the chord keep queueing.
test('the busy row: Redirect while a named turn runs and the words could go into it, with Queue beside it', () => {
  const table = []
  for (const mode of ['working', 'editing', 'question', 'result', null]) {
    for (const empty of [true, false]) {
      for (const running of [true, false]) {
        for (const steerable of [true, false]) {
          const round = roundButton(mode, { empty, canStop: true, running, steerable })
          if (round === 'redirect') table.push([mode, empty, running, steerable])
          assert.equal(queueButton(round), round === 'redirect')
        }
      }
    }
  }
  assert.deepEqual(table, [['working', false, true, true]])
  assert.deepEqual(Object.fromEntries(Object.entries(COMPOSER_MODES).map(([mode, row]) => [mode, row.busy])), { working: 'redirect', editing: null, question: null, result: null })
  // An empty box is still Stop while a turn runs, and the slash command's arrow queues.
  assert.equal(roundButton('working', { empty: true, canStop: true, running: true, steerable: false }), 'stop')
  assert.equal(roundButton('working', { empty: false, canStop: true, running: true, steerable: false }), 'send')
  assert.equal(COMPOSER_MODES.working.enter, 'queue', 'no key redirects')
})

// Desktop's busy-submit-state.ts: a turn waiting on the person (an approval, a question, a
// viewer request) cannot take words until that is answered, so typed words queue.
test('a turn waiting on the person offers no Steer or Redirect: the arrow queues', () => {
  assert.equal(roundButton('working', { empty: false, canStop: true, running: true, steerable: true, blocked: true }), 'send')
  assert.equal(queueButton(roundButton('working', { empty: false, canStop: true, running: true, steerable: true, blocked: true })), false)
  assert.equal(steerButton('working', { empty: false, running: true, steerable: true, blocked: true }), false)
  // Stop stays: an empty box still ends the task.
  assert.equal(roundButton('working', { empty: true, canStop: true, running: true, steerable: false, blocked: true }), 'stop')
  assert.equal(roundButton('working', { empty: false, canStop: true, running: true, steerable: true, blocked: false }), 'redirect')
})

test("words a turn could take are Desktop's: some text, and no slash command", () => {
  for (const text of ['Use red', '  use red  ', 'see /tmp/file', 'a/b', '//comment']) assert.equal(steerableText(text), true, text)
  for (const text of ['', '   ', '\n', '/help', '/model gpt-5', '  /fast  ', '/', '/ alone']) assert.equal(steerableText(text), false, text)
  assert.equal(steerableText(null), false)
})

const key = (name, more = {}) => ({ key: name, ...more })
const waiting = (id, text, can = ['edit', 'steer', 'remove']) => ({ id, text, can })
const rows = [waiting('a', 'Use red'), waiting('b', 'Two coats'), waiting('c', 'Not sent', ['retry', 'remove'])]

test('Enter sends text, Shift+Enter is a new line, and Cmd or Ctrl+Enter sends too', () => {
  assert.deepEqual(keyAction(key('Enter'), { mode: 'working', text: 'Use red' }), { do: 'submit' })
  assert.equal(keyAction(key('Enter', { shiftKey: true }), { mode: 'working', text: 'Use red' }), null)
  assert.deepEqual(keyAction(key('Enter', { metaKey: true }), { mode: 'working', text: 'Use red' }), { do: 'submit' })
  assert.deepEqual(keyAction(key('Enter', { ctrlKey: true }), { mode: 'working', text: 'Use red' }), { do: 'submit' })
  assert.deepEqual(keyAction(key('Enter'), { mode: 'editing', text: 'Use blue', editing: { id: 'a', text: 'Use red' } }), { do: 'submit' })
})

// The regular chat binds no key to its Steer button: typed words go into the turn only by that
// click. Enter and the chord queue them, also while the button shows (ticket 06).
test('with text, every Enter queues or adds a line, and none steers', () => {
  for (const more of [{}, { metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { metaKey: true, shiftKey: true }]) {
    const action = keyAction(key('Enter', more), { mode: 'working', text: 'Use red', rows })
    assert.ok(action === null || action.do === 'submit', JSON.stringify(more))
  }
})

test('Enter on an empty box while Hermes works sends the first waiting row it can take now', () => {
  assert.deepEqual(keyAction(key('Enter'), { mode: 'working', rows }), { do: 'steer', row: rows[0] })
  // Blank text is an empty box.
  assert.deepEqual(keyAction(key('Enter'), { mode: 'working', text: '  \n', rows }), { do: 'steer', row: rows[0] })
  // The first row Hermes would not take is passed over for the next.
  const later = [waiting('h', 'Held', ['edit', 'remove']), rows[1]]
  assert.deepEqual(keyAction(key('Enter'), { mode: 'working', rows: later }), { do: 'steer', row: rows[1] })
  // Nothing to take, or a mode whose empty Enter does nothing: the key is taken, no new line.
  assert.deepEqual(keyAction(key('Enter'), { mode: 'working', rows: [] }), { do: 'nothing' })
  assert.deepEqual(keyAction(key('Enter'), { mode: 'editing', rows, editing: { id: 'a', text: 'Use red' } }), { do: 'nothing' })
  assert.deepEqual(keyAction(key('Enter', { metaKey: true }), { mode: 'working', rows }), { do: 'nothing' })
})

test('C11: Enter held down is one press: its repeats send nothing and steer nothing', () => {
  const held = more => key('Enter', { repeat: true, ...more })
  // The first press queued the draft and emptied the box; the repeat finds a row to steer.
  assert.deepEqual(keyAction(held(), { mode: 'working', rows }), { do: 'nothing' })
  assert.deepEqual(keyAction(held(), { mode: 'working', text: 'Use red', rows }), { do: 'nothing' })
  assert.deepEqual(keyAction(held({ metaKey: true }), { mode: 'working', text: 'Use red' }), { do: 'nothing' })
  for (const mode of ['question', 'result']) assert.deepEqual(keyAction(held(), { mode, text: 'Use red' }), { do: 'nothing' })
  assert.deepEqual(keyAction(held(), { mode: 'editing', text: 'Use blue', editing: { id: 'a', text: 'Use red' } }), { do: 'nothing' })
  // A held Shift+Enter still adds lines, and held arrows still walk.
  assert.equal(keyAction(held({ shiftKey: true }), { mode: 'working', text: 'Use red' }), null)
  assert.deepEqual(keyAction(key('ArrowUp', { repeat: true }), { mode: 'working', rows }), { do: 'edit', row: rows[1] })
})

test('Enter during IME input, and Return on a touch keyboard, are left to the box', () => {
  assert.equal(keyAction(key('Enter', { nativeEvent: { isComposing: true } }), { mode: 'working', text: 'にほん' }), null)
  assert.equal(keyAction(key('Enter', { keyCode: 229 }), { mode: 'working', rows }), null)
  assert.equal(keyAction(key('ArrowUp', { nativeEvent: { isComposing: true } }), { mode: 'working', rows }), null)
  assert.equal(keyAction(key('Enter'), { mode: 'working', text: 'Use red', coarse: true }), null)
  assert.equal(keyAction(key('Enter'), { mode: 'working', rows, coarse: true }), null)
  assert.deepEqual(keyAction(key('Enter', { metaKey: true }), { mode: 'working', text: 'Use red', coarse: true }), { do: 'submit' })
})

test('Up on an empty box opens the newest waiting row that can be edited', () => {
  assert.deepEqual(keyAction(key('ArrowUp'), { mode: 'working', rows }), { do: 'edit', row: rows[1] })
  assert.deepEqual(keyAction(key('ArrowUp'), { mode: 'working', rows: [waiting('h', 'Held', ['edit', 'remove'])] }), { do: 'edit', row: { id: 'h', text: 'Held', can: ['edit', 'remove'] } })
  // A typed draft is never replaced, and Down on an empty box does nothing.
  assert.equal(keyAction(key('ArrowUp'), { mode: 'working', text: 'x', rows }), null)
  assert.equal(keyAction(key('ArrowUp'), { mode: 'working', text: ' ', rows }), null)
  assert.equal(keyAction(key('ArrowDown'), { mode: 'working', rows }), null)
  assert.equal(keyAction(key('ArrowUp', { shiftKey: true }), { mode: 'working', rows }), null)
  // A reply or review box keeps its arrows.
  assert.equal(keyAction(key('ArrowUp'), { mode: 'question', rows }), null)
})

test('Up and Down walk the waiting rows while the one in the box is unchanged', () => {
  const editing = { id: 'b', text: 'Two coats' }
  assert.deepEqual(keyAction(key('ArrowUp'), { mode: 'editing', text: 'Two coats', rows, editing }), { do: 'edit', row: rows[0] })
  // Down past the newest row ends the edit; Up at the oldest stays.
  assert.deepEqual(keyAction(key('ArrowDown'), { mode: 'editing', text: 'Two coats', rows, editing }), { do: 'cancel' })
  assert.deepEqual(keyAction(key('ArrowDown'), { mode: 'editing', text: 'Use red', rows, editing: { id: 'a', text: 'Use red' } }), { do: 'edit', row: rows[1] })
  assert.deepEqual(keyAction(key('ArrowUp'), { mode: 'editing', text: 'Use red', rows, editing: { id: 'a', text: 'Use red' } }), { do: 'nothing' })
  // Once the text was changed the arrows move the caret.
  assert.equal(keyAction(key('ArrowUp'), { mode: 'editing', text: 'Two coats of red', rows, editing }), null)
  // The row left the queue meanwhile.
  assert.equal(keyAction(key('ArrowUp'), { mode: 'editing', text: 'Gone', rows, editing: { id: 'z', text: 'Gone' } }), null)
})

test('with nothing waiting, Up and Down recall the messages sent earlier', () => {
  const history = ['Paint the fence', 'Use red']
  assert.deepEqual(keyAction(key('ArrowUp'), { mode: 'working', history }), { do: 'recall', index: 1 })
  assert.deepEqual(keyAction(key('ArrowUp'), { mode: 'working', text: 'Use red', history, browsing: 1 }), { do: 'recall', index: 0 })
  assert.deepEqual(keyAction(key('ArrowUp'), { mode: 'working', text: 'Paint the fence', history, browsing: 0 }), { do: 'nothing' })
  assert.deepEqual(keyAction(key('ArrowDown'), { mode: 'working', text: 'Paint the fence', history, browsing: 0 }), { do: 'recall', index: 1 })
  // Down past the newest gives the empty box back.
  assert.deepEqual(keyAction(key('ArrowDown'), { mode: 'working', text: 'Use red', history, browsing: 1 }), { do: 'recall', index: null })
  // A recalled message that was changed is a draft: the arrows are the box's again.
  assert.equal(keyAction(key('ArrowUp'), { mode: 'working', text: 'Use red!', history, browsing: 1 }), null)
  assert.equal(keyAction(key('ArrowUp'), { mode: 'working', history: [] }), null)
  // Waiting rows come first.
  assert.deepEqual(keyAction(key('ArrowUp'), { mode: 'working', rows, history }), { do: 'edit', row: rows[1] })
})

test('Escape is never the box\'s own key: the composer has one handler for it, asked after the layers above', () => {
  assert.equal(keyAction(key('Escape'), { mode: 'editing', text: 'x', rows, editing: { id: 'a', text: 'Use red' } }), null)
  assert.equal(keyAction(key('Escape'), { mode: 'working', rows }), null)
  assert.equal(keyAction(key('Escape'), { mode: 'working', text: 'draft', rows }), null)
})

test('C12: one decision says whose an Escape is', () => {
  const inside = { closest: selector => (selector === `[${KEEPS_ESCAPE}]` ? {} : null) }
  const outside = { closest: () => null }
  const escape = more => ({ key: 'Escape', defaultPrevented: false, target: inside, ...more })
  // The dialog, asked while it is the topmost layer.
  assert.equal(keepsEscape(escape({ target: outside })), false, 'it closes the popup')
  assert.equal(keepsEscape(escape()), true, 'an edit is open there: passed down')
  assert.equal(keepsEscape(escape({ target: outside, isComposing: true })), true, 'the IME has it')
  assert.equal(keepsEscape(escape({ target: outside, keyCode: 229 })), true)
  // The element inside. An untouched press is its own (the browser page has no dialog).
  assert.equal(ownsEscape(escape()), true)
  assert.equal(ownsEscape({ nativeEvent: escape() }), true, 'a React event reads the same')
  // A tooltip or menu above took it.
  assert.equal(ownsEscape(escape({ defaultPrevented: true })), false)
  // The dialog passed it down, and marked it taken so the host leaves the popup open.
  const passed = escape()
  keepsEscape(passed)
  passed.defaultPrevented = true
  assert.equal(ownsEscape(passed), true)
  // An IME's Escape is nobody else's, passed down or not.
  const ime = escape({ isComposing: true })
  keepsEscape(ime)
  assert.equal(ownsEscape(ime), false)
  assert.equal(ownsEscape(escape({ keyCode: 229 })), false)
  assert.equal(ownsEscape({ key: 'Enter', defaultPrevented: false }), false)
})

test('what Up recalls is what the person typed in this chat: never the reminder itself, nor one twice in a row', () => {
  const user = (text, extra = {}) => ({ kind: 'user', text, ...extra })
  const entries = [user('Paint the fence'), { kind: 'assistant', text: 'On it' }, user('Use red'), user(null), user('Use red'), user('Two coats', { steer: true }), user('x'.repeat(5000))]
  assert.deepEqual(sentBefore({ entries }, 4000), ['Use red', 'Two coats'])
  // Only the last turns were sent: the first prompt on screen is a typed one.
  assert.deepEqual(sentBefore({ entries: entries.slice(2, 3), truncated: true }), ['Use red'])
  assert.deepEqual(sentBefore(null), [])
})
