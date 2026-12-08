import assert from 'node:assert/strict'
import { test } from 'node:test'

import { partialResultId } from '../src/lib/partial-result.js'
import { foldRows } from '../src/lib/turn-fold.js'

const user = (id, at, text = id, extra = {}) => ({ kind: 'user', id, at, text, ...extra })
const say = (id, at, text = id) => ({ kind: 'assistant', id, at, text })
const tool = (id, at, status = 'completed') => ({ kind: 'tool', id, at, endedAt: at + 1, label: `Ran ${id}`, live: `Running ${id}`, status })
const error = (id, at, text = 'Hermes ended the turn (interrupted).') => ({ kind: 'error', id, at, text })
const finish = (id, at, text = id) => ({ kind: 'handback', id, at, ask: false, text })
const ask = (id, at, text = id) => ({ kind: 'handback', id, at, ask: true, text })
const attempt = outcome => [{ id: 2, outcome }, { id: 1, outcome: 'review_requested' }]

test('an interrupted run labels the last thing Hermes said after the last prompt', () => {
  const entries = [user('u', 0), say('a', 2, 'Looking at file managers.'), tool('t', 3), say('b', 5, 'Marta is free and two-pane.'), tool('cut', 6, 'stopped'), error('e', 7)]
  assert.equal(partialResultId(attempt('failed'), entries), 'b')
  // A failed turn never folds, so the labeled message is on screen.
  assert.ok(foldRows(entries).some(row => row.id === 'b' && !row.folded))
})

test('crashed and timed out runs are partial too; a stop the person made is not', () => {
  const entries = [user('u', 0), say('a', 2), error('e', 3, 'Hermes stopped answering during this run.')]
  assert.equal(partialResultId(attempt('crashed'), entries), 'a')
  assert.equal(partialResultId(attempt('timed_out'), entries), 'a')
  assert.equal(partialResultId(attempt('reclaimed'), entries), null)
  assert.equal(partialResultId(attempt('archived'), entries), null)
})

test('a failed run with no agent output has no partial result', () => {
  const entries = [user('u', 0), tool('t', 1), tool('bad', 2, 'failed'), error('e', 3)]
  assert.equal(partialResultId(attempt('failed'), entries), null)
})

test("Hermes' own failed-turn notice is not output", () => {
  // Sandbox: a gateway restart saved "Gateway shutting down: …" after the agent's last words.
  const notice = { ...say('n', 8, 'Gateway shutting down: this turn was interrupted and will not be run again.'), failedTurn: true }
  const said = [user('u', 0), say('a', 2, 'Checked two of the four so far.'), tool('cut', 6, 'stopped'), notice, error('e', 9)]
  assert.equal(partialResultId(attempt('failed'), said), 'a')
  assert.equal(partialResultId(attempt('failed'), [user('u', 0), tool('cut', 6, 'stopped'), notice, error('e', 9)]), null)
})

test('output from before the last prompt is not partial', () => {
  // The first turn said something and failed; Retry's prompt then failed before Hermes said anything.
  const entries = [user('u', 0), say('a', 1), error('e1', 2), user('retry', 5, null), error('e2', 6)]
  assert.equal(partialResultId(attempt('failed'), entries), null)
})

test('a finished result, and a run still going, have no partial result', () => {
  const delivered = [user('u', 0), say('a', 1), finish('f', 2, 'Marta is the best free pick.')]
  assert.equal(partialResultId(attempt('review_requested'), delivered), null)
  assert.equal(partialResultId(attempt('completed'), delivered), null)
  const running = [user('u', 0), say('a', 1)]
  assert.equal(partialResultId(attempt('running'), running), null)
  // The chat already runs a new prompt (a message typed in Hermes) before the board sees it.
  assert.equal(partialResultId(attempt('failed'), [user('u', 0), say('a', 1), error('e', 2)], { running: true }), null)
})

test('a turn that did not end in a failure is not labeled', () => {
  // No error or stop row: the turn folds like a finished one, so nothing is called partial.
  const entries = [user('u', 0), say('a', 1)]
  assert.equal(partialResultId(attempt('failed'), entries), null)
})

test('a question is not output; the words before it are', () => {
  const entries = [user('u', 0), say('a', 1, 'Checked two of four.'), ask('q', 2, 'Paid ones too?'), error('e', 3)]
  assert.equal(partialResultId(attempt('failed'), entries), 'a')
})

test('a steer stays in its turn: the last output after the prompt is labeled', () => {
  const steer = user('s', 3, 'Only free ones', { steer: true })
  assert.equal(partialResultId(attempt('failed'), [user('u', 0), say('a', 1), steer, say('b', 4), error('e', 5)]), 'b')
  assert.equal(partialResultId(attempt('failed'), [user('u', 0), say('a', 1), steer, error('e', 5)]), 'a')
})

test('an interrupted marker ends the turn like an error row', () => {
  const entries = [user('u', 0), say('a', 1), { kind: 'stopped', id: 'm9', at: 2 }]
  assert.equal(partialResultId(attempt('failed'), entries), 'a')
})

test('empty or missing input has no partial result', () => {
  assert.equal(partialResultId([], [user('u', 0), say('a', 1), error('e', 2)]), null)
  assert.equal(partialResultId(undefined, undefined), null)
  assert.equal(partialResultId(attempt('failed'), [user('u', 0), say('a', 1, '   '), error('e', 2)]), null)
})

test('a message typed while the run waited, then cut off with no stop marker, is a partial result (#173 S4)', () => {
  // chat_preview puts the run's failure after the typed message, so it ends the last turn.
  const entries = [user('u', 0), say('a', 2, 'Primed the fence.'), user('typed', 10, 'Also do the gate'), say('b', 15, 'Primed the gate.'), error('e', 20, 'Hermes finished without handing back a result.')]
  assert.equal(partialResultId(attempt('crashed'), entries), 'b')
})
