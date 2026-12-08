import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createUndo, UNDO_MS, undoOf } from '../src/lib/undo.js'

const card = (extra = {}) => ({ id: 'c1', owner: 'human', column: 'Done', source: { id: 'r1', title: 'Milk', rules: [] }, ...extra })

test('a completion goes back to the column it came from', () => {
  assert.deepEqual(undoOf(card(), 'In progress', 'complete'), { cardId: 'c1', to: 'In progress' })
  assert.deepEqual(undoOf(card(), 'To do', 'complete'), { cardId: 'c1', to: 'To do' })
})

test('a move between To do and In progress goes back, and a reopen goes back to Done', () => {
  assert.deepEqual(undoOf(card({ column: 'In progress' }), 'To do', 'progress'), { cardId: 'c1', to: 'To do' })
  assert.deepEqual(undoOf(card({ column: 'To do' }), 'Done', 'reopen'), { cardId: 'c1', to: 'Done' })
})

test('a repeating reminder’s completion goes back only when its save says it can, by that save', () => {
  const repeating = card({ source: { id: 'r1', rules: [{ frequency: 'daily' }] } })
  const after = { id: 'r1', due: { year: 2030, month: 3, day: 2 } }
  const saved = { status: 'ok', operation_id: 'op1', undo: true, current: after }
  // It names the reminder as that save left it, not whatever the board last read.
  assert.deepEqual(undoOf(repeating, 'In progress', 'complete', saved), { cardId: 'c1', to: 'In progress', completion: 'op1', after })
  assert.deepEqual(undoOf(card({ recurring: true }), 'To do', 'complete', saved), { cardId: 'c1', to: 'To do', completion: 'op1', after })
  // A repeat that ends after a count, a fixed-time alarm or the last time: Apple can't be put back.
  for (const result of [{ ...saved, undo: false }, { status: 'ok', operation_id: 'op1' }, { ...saved, operation_id: undefined }, null]) {
    assert.equal(undoOf(repeating, 'To do', 'complete', result), null)
  }
  // A one-off's completion never needs the save's word: it is reopened.
  assert.deepEqual(undoOf(card(), 'To do', 'complete', { status: 'ok', operation_id: 'op1', undo: false }), { cardId: 'c1', to: 'To do' })
})

test('one Hermes had and agent moves offer no undo', () => {
  assert.equal(undoOf(card({ recurring: true, agent: { status: 'stopped' } }), 'To do', 'complete', { operation_id: 'op1', undo: true }), null)
  // Taking a repeating reminder from To do to In progress is still a plain move back.
  assert.deepEqual(undoOf(card({ recurring: true, column: 'In progress' }), 'To do', 'progress'), { cardId: 'c1', to: 'To do' })
  // A task Hermes had, stopped or finished and reopened, is yours, but the board can't reopen it.
  assert.equal(undoOf(card({ agent: { status: 'stopped' } }), 'To do', 'complete'), null)
  assert.equal(undoOf(card({ finishedBefore: true }), 'To do', 'complete'), null)
  assert.deepEqual(undoOf(card({ agent: { status: 'stopped' }, column: 'In progress' }), 'To do', 'progress'), { cardId: 'c1', to: 'To do' })
  for (const action of ['ready', 'accept', 'confirm', 'create', 'edit', undefined]) assert.equal(undoOf(card(), 'To do', action), null, action)
  assert.equal(undoOf(card(), null, 'complete'), null)
  assert.equal(undoOf(null, 'To do', 'complete'), null)
})

test('Z takes the move back while its toast shows, and does nothing once it is gone', () => {
  let clock = 1000
  const undo = createUndo({ now: () => clock })
  undo.offer({ cardId: 'c1', to: 'To do' })
  clock += UNDO_MS - 1
  assert.equal(undo.take().cardId, 'c1')
  // Taken once: a second Z has nothing left to undo.
  assert.equal(undo.take(), null)

  undo.offer({ cardId: 'c1', to: 'To do' })
  clock += UNDO_MS
  assert.equal(undo.take(), null)
})

test('a toast closed early ends its undo; closing an older toast leaves the newer one', () => {
  let clock = 0
  const undo = createUndo({ now: () => clock })
  const first = undo.offer({ cardId: 'c1', to: 'To do' })
  undo.close(first)
  assert.equal(undo.take(), null)

  const older = undo.offer({ cardId: 'c1', to: 'To do' })
  undo.offer({ cardId: 'c2', to: 'In progress' })
  undo.close(older)
  assert.equal(undo.take().cardId, 'c2')

  undo.offer({ cardId: 'c1', to: 'To do' })
  undo.clear()
  assert.equal(undo.take(), null)
})

test('only the newest move can be undone: no multi-level undo', () => {
  let clock = 0
  const undo = createUndo({ now: () => clock })
  undo.offer({ cardId: 'c1', to: 'To do' })
  clock += 1000
  undo.offer({ cardId: 'c2', to: 'In progress' })
  assert.equal(undo.take().cardId, 'c2')
  assert.equal(undo.take(), null)
})

test('closing says whether that undo was still held, so its toast goes only then', () => {
  let clock = 0
  const undo = createUndo({ now: () => clock })
  const snooze = undo.offer({ run: () => {} })
  assert.equal(undo.close(snooze), true)
  assert.equal(undo.close(snooze), false)
  const older = undo.offer({ run: () => {} })
  undo.offer({ cardId: 'c2', to: 'In progress' })
  assert.equal(undo.close(older), false)
  assert.equal(undo.take().cardId, 'c2')
})
