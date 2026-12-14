// Ported from T3 Code's MessagesTimeline.logic.test.ts (origin/main) and
// orchestrationTimingCopy, with Nicky's toolCallVisibility: hideSuccessful.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { chatThread, foldRows, formatDuration, formatWorkingTimer, latestTurnId, turnsOf, withBoard } from '../src/lib/turn-fold.js'

const user = (id, at, text = id, extra = {}) => ({ kind: 'user', id, at, text, ...extra })
const say = (id, at, text = id) => ({ kind: 'assistant', id, at, text })
const think = (id, at, text = 'Thinking it over') => ({ kind: 'reasoning', id, at, text })
const tool = (id, at, status = 'completed', extra = {}) => ({ kind: 'tool', id, at, endedAt: at + 1, label: `Ran ${id}`, live: `Running ${id}`, status, ...extra })
const ids = rows => rows.map(row => row.id)

test('durations read like T3', () => {
  assert.equal(formatDuration(850), '850ms')
  assert.equal(formatDuration(0.4), '1ms')
  assert.equal(formatDuration(4_200), '4.2s')
  assert.equal(formatDuration(42_000), '42s')
  assert.equal(formatDuration(59_500), '1m 0s') // rounds before choosing the unit
  assert.equal(formatDuration(72_000), '1m 12s')
  assert.equal(formatDuration(3_785_000), '1h 3m 5s')
  assert.equal(formatDuration(3_605_000), '1h 5s')
  assert.equal(formatDuration(7_200_000), '2h')
  assert.equal(formatDuration(-1), '0ms')
  assert.equal(formatWorkingTimer(7.9), '7s')
  assert.equal(formatWorkingTimer(72), '1m 12s')
})

test('running: nothing folds, a Working row under the prompt and the live step last', () => {
  const entries = [user('u', 0), think('r', 2), tool('ok', 3), say('a', 5, 'Checked.'), tool('bad', 6, 'failed', { error: 'Not found' }), tool('now', 8, 'running')]
  const rows = foldRows(entries, { running: true })
  // hideSuccessful: the finished step that worked is hidden; the failure shows.
  assert.deepEqual(ids(rows), ['u', 'working:u', 'r', 'a', 'bad', 'live:now'])
  assert.equal(rows[1].since, 0)
  assert.deepEqual(rows.at(-1), { kind: 'live', id: 'live:now', label: 'Running now', tool: true })
  assert.ok(!rows.some(row => row.kind === 'fold'))
})

test('running with no tool going says Thinking', () => {
  const rows = foldRows([user('u', 0), tool('ok', 1)], { running: true })
  assert.deepEqual(ids(rows), ['u', 'working:u', 'live:u'])
  assert.equal(rows.at(-1).label, 'Thinking')
})

test('settled: the first message and work fold behind Worked for, the final answer stays', () => {
  // T3 "folds the first assistant message and settled work before the terminal response".
  const entries = [user('user-entry', 0), say('assistant-first', 5), tool('work-1', 8), say('assistant-final', 22, 'Done')]
  const rows = foldRows(entries)
  assert.deepEqual(ids(rows), ['user-entry', 'fold:user-entry', 'assistant-final'])
  assert.equal(rows[1].label, 'Worked for 22s')
  assert.equal(rows[1].expanded, false)
  const open = foldRows(entries, { expanded: new Set(['fold:user-entry']) })
  // Expanded in place; the successful step stays hidden (hideSuccessful).
  assert.deepEqual(ids(open), ['user-entry', 'fold:user-entry', 'assistant-first', 'assistant-final'])
  assert.equal(open[2].folded, true)
})

test('a failed step before the final answer folds with the rest; one after it stays', () => {
  const rows = foldRows([user('u', 0), tool('early', 2, 'failed'), say('final', 10), tool('late', 11, 'failed')])
  assert.deepEqual(ids(rows), ['u', 'fold:u', 'final', 'late'])
})

test('a handback is the message a settled turn keeps; closing words after it fold', () => {
  const entries = [user('u', 0), say('a', 3, 'Looking.'), { kind: 'handback', id: 'h', at: 9, ask: false, text: 'Painted it.' }, say('done', 10, 'Done.')]
  assert.deepEqual(ids(foldRows(entries)), ['u', 'fold:u', 'h'])
})

test('an open question stays visible', () => {
  const entries = [user('u', 0), think('r', 1), { kind: 'handback', id: 'q', at: 4, ask: true, text: 'Which blue?' }, say('after', 5, 'Asked.')]
  // The question is the kept message; earlier work and the closing words after it fold.
  assert.deepEqual(ids(foldRows(entries)), ['u', 'fold:u', 'q'])
  // An earlier question in a turn that went on to a result stays too.
  const later = [user('u', 0), { kind: 'handback', id: 'q', at: 2, ask: true, text: 'Which?' }, say('a', 3), { kind: 'handback', id: 'h', at: 6, ask: false, text: 'Done' }]
  assert.deepEqual(ids(foldRows(later)), ['u', 'fold:u', 'q', 'h'])
})

test('several agent messages: only the last stays, each turn folds on its own', () => {
  const entries = [user('u1', 0), say('a1', 2), say('a2', 4), say('a3', 7), user('u2', 20), say('b1', 21), say('b2', 25)]
  const rows = foldRows(entries)
  assert.deepEqual(ids(rows), ['u1', 'fold:u1', 'a3', 'u2', 'fold:u2', 'b2'])
  assert.equal(rows[1].label, 'Worked for 7s')
  assert.equal(rows[4].label, 'Worked for 5s')
})

test('reasoning only counts as work', () => {
  const rows = foldRows([user('u', 0), think('r', 1), say('a', 4, 'Done')])
  assert.deepEqual(ids(rows), ['u', 'fold:u', 'a'])
})

test('no fold row when there is nothing to hide', () => {
  // Only successful steps (hidden anyway) and the answer: T3 adds no fold row.
  assert.deepEqual(ids(foldRows([user('u', 0), tool('ok', 1), say('a', 3)])), ['u', 'a'])
  assert.deepEqual(ids(foldRows([user('u', 0), say('a', 3)])), ['u', 'a'])
})

test('a failed turn never folds and says why', () => {
  const entries = [user('u', 0), think('r', 1), say('a', 2), { kind: 'error', id: 'e', at: 5, text: 'Hermes ended the turn (interrupted).' }]
  assert.deepEqual(ids(foldRows(entries)), ['u', 'r', 'a', 'e'])
})

test('a stopped turn never folds; You stopped only for a stop the board verified', () => {
  // T3 "hides the interruption request while keeping intervening work": no fold.
  const entries = [user('u', 0, 'u', { request: 'r1' }), think('r', 1), tool('cut', 3, 'stopped', { endedAt: 47 }), { kind: 'stopped', id: 's', at: 47 }]
  const verified = foldRows(entries, { stops: { verified: new Set(['r1']), latest: 'verified' } })
  assert.deepEqual(ids(verified), ['u', 'r', 'cut', 'stopped:u'])
  assert.equal(verified.at(-1).label, 'You stopped after 47s')
  assert.equal(verified.find(row => row.id === 'cut').status, 'stopped')
  assert.equal(foldRows([user('u', null), { kind: 'stopped', id: 's', at: null }], { stops: { verified: new Set(), latest: 'verified' } }).at(-1).label, 'You stopped this response')
  // The chat's interruption marker alone (no stop on the board, or Hermes gave up): no stop is claimed.
  for (const stops of [undefined, { verified: new Set(), latest: null }, { verified: new Set(), latest: 'unverified' }]) {
    const unsure = foldRows(entries, { stops })
    assert.deepEqual(ids(unsure), ['u', 'r', 'cut', 'stopped:u'])
    assert.equal(unsure.at(-1).label, 'Worked for 47s')
    assert.equal(unsure.find(row => row.id === 'cut').status, 'ended')
  }
  // An earlier turn says You stopped only when its own attempt's stop was verified.
  const later = [...entries, user('v', 50, 'v', { request: 'r2' }), say('a', 52)]
  assert.equal(foldRows(later, { stops: { verified: new Set(['r1']), latest: null } }).find(row => row.id === 'stopped:u').label, 'You stopped after 47s')
  assert.equal(foldRows(later, { stops: { verified: new Set(), latest: 'verified' } }).find(row => row.id === 'stopped:u').label, 'Worked for 47s')
})

test('while the board still clears a stop, the newest turn reads as working', () => {
  const entries = [user('u', 0, 'u', { request: 'r1' }), think('r', 1), tool('cut', 3, 'stopped', { endedAt: 47 }), { kind: 'stopped', id: 's', at: 47 }]
  const rows = foldRows(entries, { stops: { verified: new Set(), latest: 'stopping' } })
  assert.deepEqual(ids(rows), ['u', 'working:u', 'r', 'cut', 'live:u'])
  assert.equal(rows.find(row => row.id === 'cut').status, 'ended')
  assert.ok(!rows.some(row => row.kind === 'stopped'))
  // Earlier turns are history: they keep their own wording.
  const older = foldRows([...entries, user('v', 50), say('a', 52)], { stops: { verified: new Set(), latest: 'stopping' } })
  assert.equal(older.find(row => row.id === 'stopped:u').label, 'Worked for 47s')
  assert.equal(older.at(-1).kind, 'live')
})

test('a steer before output keeps the header at the prompt', () => {
  // T3 "keeps the duration header at the initiating prompt when steer arrives before output".
  const entries = [user('initial-prompt', 0), user('steer', 5, 'steer', { steer: true }), tool('work', 8), think('w', 9), say('final', 20, 'Done')]
  for (const running of [true, false]) {
    for (const open of [true, false]) {
      const rows = foldRows(entries, { running, expanded: new Set(open ? ['fold:initial-prompt'] : []) })
      assert.deepEqual(ids(rows).slice(0, 3), ['initial-prompt', running ? 'working:initial-prompt' : 'fold:initial-prompt', 'steer'])
      if (!running) assert.equal(rows[1].label, 'Worked for 20s')
      assert.ok(ids(rows).includes('final'))
      assert.equal(ids(rows).includes('w'), running || open)
    }
  }
})

test('a steer after output splits the turn: Continued for under the steer, total on top', () => {
  // T3 "splits a settled turn's work at each steer and keeps the total time on top".
  const entries = [user('u', 0), think('r1', 2), say('a1', 4), user('s1', 10, 's1', { steer: true }), user('s2', 11, 's2', { steer: true }), think('r2', 14), say('final', 30)]
  const rows = foldRows(entries)
  assert.deepEqual(ids(rows), ['u', 'fold:u', 's1', 's2', 'fold:u:steer:s2', 'final'])
  assert.equal(rows[1].label, 'Worked for 30s')
  assert.equal(rows[4].label, 'Continued for 19s')
  const open = foldRows(entries, { expanded: new Set(['fold:u:steer:s2']) })
  assert.deepEqual(ids(open), ['u', 'fold:u', 's1', 's2', 'fold:u:steer:s2', 'r2', 'final'])
})

test('a board prompt with carried replies is one prompt; a retry is a turn with no bubble', () => {
  const entries = [
    user('m1', 0, 'Paint the fence', { request: 'r1' }),
    user('m1:1', 0, 'Navy', { request: 'r1' }),
    say('a', 3),
    user('m3', 10, null, { request: 'r2' }),
    say('b', 12)
  ]
  assert.equal(turnsOf(entries).length, 2)
  assert.deepEqual(ids(foldRows(entries)), ['m1', 'm1:1', 'a', 'b'])
  assert.equal(latestTurnId(entries), 'm3')
})

test('a finish handback is a result only once the board has it for review', () => {
  const entries = [user('u', 1, 'Paint'), { kind: 'handback', id: 'h', at: 4, ask: false, text: 'Painted.' }]
  assert.deepEqual(chatThread(entries).map(item => item.kind ?? null), [null, 'note'])
  assert.deepEqual(chatThread(entries, { resultReady: true }).map(item => item.kind ?? null), [null, 'result'])
})

test('the chat as a thread: your words and what Hermes said', () => {
  const thread = chatThread([user('u', 1, 'Navy'), user('x', 2, null), say('a', 3, 'Ok'), { kind: 'handback', id: 'h', at: 4, ask: true, text: 'Which?' }, tool('t', 5)])
  assert.deepEqual(thread.map(item => [item.type, item.kind ?? null, item.text]), [
    ['you', null, 'Navy'],
    ['hermes', 'note', 'Ok'],
    ['hermes', 'question', 'Which?']
  ])
  // A reply's files, by name, stay with it: one of files alone still counts as yours.
  const shot = [{ kind: 'image', name: 'shot.png' }]
  assert.deepEqual(chatThread([{ ...user('f', 6, ''), attachments: shot }]), [{ type: 'you', text: '', at: 6, attachments: shot }])
})

test('the board\'s lines sit in the chat by time and the thread\'s labels carry over', () => {
  const handback = (id, at, text, extra = {}) => ({ kind: 'handback', id, at, text, ask: false, ...extra })
  const entries = [
    user('u1', 0, 'Paint the deck'), tool('t1', 1), handback('h1', 2, 'Painted it.'),
    // Typed in the chat: its reply, with no handback, is the result the board took.
    user('u2', 10, 'Is it dry yet?'), say('a2', 12, 'Not yet,   give it an hour.'),
    user('u3', 20, 'Paint the rail too'), tool('t3', 21, 'stopped'), { kind: 'stopped', id: 's3', at: 22 }
  ]
  const rows = foldRows(entries, { stops: { verified: new Set(), latest: 'verified' } })
  const lines = [{ label: 'Your queued message was cancelled too', at: 25 }]
  const shown = withBoard(rows, lines, ['Painted it.', 'Not yet, give it an hour.'])
  assert.deepEqual(shown.map(row => [row.kind, row.text ?? row.label, row.asks ?? row.round ?? null]), [
    ['user', 'Paint the deck', null],
    ['handback', 'Painted it.', 'earlier'],
    ['user', 'Is it dry yet?', 'changes'],
    ['assistant', 'Not yet,   give it an hour.', 'latest'],
    ['user', 'Paint the rail too', 'changes'],
    ['tool', 'Ran t3', null],
    ['stopped', 'You stopped after 2s', null],
    ['board', 'Your queued message was cancelled too', null]
  ])
})

test('an Accept ends the round: chat after it is plain, and a handback the board never took is no result', () => {
  const entries = [user('u1', 0, 'Paint the deck'), { kind: 'handback', id: 'h1', at: 2, text: 'Painted it.', ask: false }, user('u2', 30, 'Thanks!'), { kind: 'handback', id: 'h2', at: 31, text: 'Any time.', ask: false }, user('u3', 40, 'Again?'), say('a3', 41, 'Painted it.')]
  const shown = withBoard(foldRows(entries), [{ label: 'Accepted', glyph: 'check', at: 5, accepted: true }], ['Painted it.'])
  assert.deepEqual(shown.map(row => [row.kind, row.text ?? row.label, row.asks ?? row.round ?? (row.result ? 'result' : null)]), [
    ['user', 'Paint the deck', null],
    ['handback', 'Painted it.', 'result'],
    ['board', 'Accepted', null],
    ['user', 'Thanks!', null],
    ['handback', 'Any time.', null],
    ['user', 'Again?', null],
    ['assistant', 'Painted it.', null]
  ])
})

test('a board line closes its turn, after what Hermes said there once it stopped', () => {
  const entries = [user('u1', 0, 'Paint the gate'), say('a1', 30, 'Your request was not processed.'), user('u2', 60, 'Try again')]
  const shown = withBoard(foldRows(entries), [{ label: 'Your queued message was cancelled too', at: 25 }], [])
  assert.deepEqual(shown.map(row => row.text ?? row.label), ['Paint the gate', 'Your request was not processed.', 'Your queued message was cancelled too', 'Try again'])
})

test('a long result the chat cut short still matches the board\'s copy', () => {
  const long = 'word '.repeat(2000).trim()
  const rows = foldRows([user('u', 0), { kind: 'handback', id: 'h', at: 1, text: long.slice(0, 7999) + '…', ask: false }])
  assert.equal(withBoard(rows, [], [long]).find(row => row.kind === 'handback').result, true)
})

test("a partial result never takes a result's label, even when it repeats one the chat aged out", () => {
  // The first result's own message is gone from the chat; the cut-off turn says those words again.
  const entries = [user('u1', 10, 'Make it blue'), { kind: 'handback', id: 'h1', at: 12, text: 'Painted it blue.', ask: false }, user('u2', 20, 'Once more'), say('a2', 22, 'Painted it.'), { kind: 'error', id: 'e2', at: 23, text: 'Hermes ended the turn (interrupted).' }]
  const rows = foldRows(entries).map(row => (row.id === 'a2' ? { ...row, partial: true } : row))
  const shown = withBoard(rows, [], ['Painted it.', 'Painted it blue.'])
  const cut = shown.find(row => row.id === 'a2')
  assert.equal(cut.partial, true)
  assert.equal(cut.result, undefined)
  assert.equal(cut.round, undefined)
  // One result on screen: no Revised or Earlier label on it either.
  assert.equal(shown.find(row => row.id === 'h1').round, undefined)
})
