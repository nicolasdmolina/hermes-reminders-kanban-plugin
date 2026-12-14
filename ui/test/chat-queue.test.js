import assert from 'node:assert/strict'
import { test } from 'node:test'

import { editOutcome, flightAfter, flightKey, heldFiles, keptFlight, keptSay, mark, outboxAfter, outboxWith, queueLabel, queueRows, restoredEdit, restoredFlight, restoredOutbox, restoredParked, ROW_STATES, sendBody, sendChange, sendOutcome, steerBody, steerOutcome, steersAfter, steersOwed } from '../src/lib/chat-queue.js'
import { messagePath, messagesPath } from '../src/lib/task-link.js'

const waiting = (id, key, text) => ({ id, key, text, state: 'queued', can: ['remove'] })

test('the rows are what waits in Hermes, oldest first, each with Remove', () => {
  const rows = queueRows([waiting('a1', 'k-one', 'first'), waiting('a2', null, 'typed in Desktop')], [])
  assert.deepEqual(rows, [
    { key: 'k-one', id: 'a1', text: 'first', phase: 'queued', can: ['remove'] },
    { key: null, id: 'a2', text: 'typed in Desktop', phase: 'queued', can: ['remove'] }
  ])
})

test('a send from this popup lists at once, marked Sending, after what already waits', () => {
  const rows = queueRows([waiting('a1', 'k-one', 'first')], [{ key: 'k-two', text: 'second', phase: 'sending' }])
  assert.deepEqual(rows.map(row => [row.text, row.phase, row.can]), [
    ['first', 'queued', ['remove']],
    ['second', 'sending', []]
  ])
})

test('once Hermes answers, the row is the message it answered with, with Remove', () => {
  const rows = queueRows([], [{ key: 'k-two', text: 'second', phase: 'sent', message: waiting('a2', 'k-two', 'second'), answered: 5 }])
  assert.deepEqual(rows, [{ key: 'k-two', id: 'a2', text: 'second', phase: 'queued', can: ['remove'] }])
})

test('a send Hermes already started or ended does not list as waiting', () => {
  const started = { key: 'k', text: 'go', phase: 'sent', message: { id: 'a', key: 'k', text: 'go', state: 'running', can: [] }, answered: 1 }
  assert.deepEqual(queueRows([], [started]), [])
})

test('the chat listing a send by its key replaces the outbox row, never doubles it', () => {
  const outbox = [
    { key: 'k-two', text: 'second', phase: 'sending' },
    { key: 'k-three', text: 'third', phase: 'sent', message: waiting('a3', 'k-three', 'third'), answered: 2 }
  ]
  const rows = queueRows([waiting('a2', 'k-two', 'second'), waiting('a3', 'k-three', 'third')], outbox)
  assert.deepEqual(rows.map(row => [row.id, row.phase]), [['a2', 'queued'], ['a3', 'queued']])
})

test('a send that may not have arrived keeps its row with Retry and Remove', () => {
  const rows = queueRows([], [{ key: 'k', text: 'maybe', phase: 'not_confirmed' }, { key: 'j', text: 'refused', phase: 'not_sent' }])
  assert.deepEqual(rows.map(row => [row.text, row.phase, row.can]), [
    ['maybe', 'not_confirmed', ['retry', 'remove']],
    ['refused', 'not_sent', ['retry', 'remove']]
  ])
})

test('a removed message disappears at once, from the queue and from an answered send', () => {
  const outbox = [{ key: 'k-two', text: 'second', phase: 'sent', message: waiting('a2', 'k-two', 'second'), answered: 2 }]
  assert.deepEqual(queueRows([waiting('a1', 'k-one', 'first')], outbox, ['a1', 'a2']), [])
})

test('an answered send leaves the outbox only for a chat read asked after its answer', () => {
  const answered = mark()
  const outbox = [{ key: 'k', text: 'hi', phase: 'sent', message: waiting('a', 'k', 'hi'), answered }]
  assert.equal(outboxAfter(outbox, { queue: [] }, answered - 1), outbox, 'a read asked before the answer changes nothing')
  assert.deepEqual(outboxAfter(outbox, { queue: [] }, mark()), [])
})

test('a send on its way stays until its answer, even when the chat already lists it', () => {
  const outbox = [{ key: 'k', text: 'hi', phase: 'sending' }]
  assert.equal(outboxAfter(outbox, { queue: [waiting('a', 'k', 'hi')] }, mark()), outbox)
})

test('an unconfirmed send leaves the outbox once the chat lists it, and stays otherwise', () => {
  const outbox = [{ key: 'k', text: 'hi', phase: 'not_confirmed' }, { key: 'j', text: 'other', phase: 'not_sent' }]
  assert.deepEqual(outboxAfter(outbox, { queue: [waiting('a', 'k', 'hi')] }, mark()), [{ key: 'j', text: 'other', phase: 'not_sent' }])
  assert.equal(outboxAfter(outbox, { queue: [] }, mark()), outbox)
})

test('only Hermes saying sent is sent; no answer may have arrived; a refusal did not', () => {
  const message = waiting('a', 'k', 'hi')
  assert.deepEqual(sendOutcome({ status: 'sent', message }), { phase: 'sent', message })
  assert.deepEqual(sendOutcome({ status: 'refused', reason: 'unconfirmed' }), { phase: 'not_confirmed', reason: 'unconfirmed' })
  assert.deepEqual(sendOutcome({ status: 'refused', reason: 'closed' }), { phase: 'not_sent', reason: 'closed' })
  // Hermes does not show the task's own prompt yet: a refusal like any other, nothing on record.
  assert.deepEqual(sendOutcome({ status: 'refused', reason: 'not_yet' }), { phase: 'not_sent', reason: 'not_yet' })
  assert.deepEqual(sendOutcome({ status: 'unavailable_owner' }), { phase: 'not_sent', reason: 'unavailable_owner' })
  assert.deepEqual(sendOutcome(null, new Error('Failed to fetch')), { phase: 'not_confirmed', reason: 'unavailable' })
  assert.deepEqual(sendOutcome(null, new Error('502: bad gateway')), { phase: 'not_confirmed', reason: 'unavailable' })
  assert.deepEqual(sendOutcome(null, new Error('401: sign in')), { phase: 'not_sent', reason: 'sign_in' })
  assert.deepEqual(sendOutcome(null, new Error('422: invalid')), { phase: 'not_sent', reason: 'unavailable' })
})

test('a send answer changes its row: the message it was answered with, or why it was not sent', () => {
  const message = waiting('a', 'k', 'hi')
  assert.deepEqual(sendChange(sendOutcome({ status: 'sent', message }), 7), { phase: 'sent', message, answered: 7 })
  assert.deepEqual(sendChange(sendOutcome({ status: 'refused', reason: 'full' }), 7), { phase: 'not_sent', reason: 'full' })
  assert.deepEqual(sendChange(sendOutcome({ status: 'refused', reason: 'not_yet' }), 7), { phase: 'not_sent', reason: 'not_yet' })
})

test('a row changes or leaves by its key', () => {
  const outbox = [{ key: 'k', text: 'hi', phase: 'sending' }, { key: 'j', text: 'yo', phase: 'not_sent' }]
  assert.deepEqual(outboxWith(outbox, 'k', { phase: 'not_confirmed' }), [{ key: 'k', text: 'hi', phase: 'not_confirmed' }, outbox[1]])
  assert.deepEqual(outboxWith(outbox, 'j', null), [outbox[0]])
})

test('a kept outbox comes back for its own task only, with an unanswered send to retry', () => {
  const saved = { taskId: 't1', rows: [{ key: 'k', text: 'hi', phase: 'sending' }, { key: 'j', text: 'yo', phase: 'sent', message: waiting('a', 'j', 'yo'), answered: 99 }, { key: 3 }] }
  assert.deepEqual(restoredOutbox(saved, 't1'), [
    { key: 'k', text: 'hi', phase: 'not_confirmed' },
    { key: 'j', text: 'yo', phase: 'sent', message: waiting('a', 'j', 'yo'), answered: 0 }
  ])
  assert.deepEqual(restoredOutbox(saved, 't2'), [])
  assert.deepEqual(restoredOutbox(null, 't1'), [])
})

// -- Steer (ticket 02) ----------------------------------------------------------------------

const steerable = (id, key, text) => ({ ...waiting(id, key, text), can: ['remove', 'steer'] })

test('Steer is offered only where the server says, and a message on its way in has nothing to press', () => {
  const rows = queueRows([steerable('a1', null, 'first'), waiting('a2', null, 'second'), { id: 'a3', key: null, text: 'third', state: 'steering', can: [] }], [])
  assert.deepEqual(rows.map(row => [row.text, row.phase, row.can]), [
    ['first', 'queued', ['remove', 'steer']],
    ['second', 'queued', ['remove']],
    ['third', 'steering', []]
  ])
})

test('a steer on its way shows at once, before any chat read says so', () => {
  const queue = [steerable('a1', null, 'first'), steerable('a2', null, 'second')]
  assert.deepEqual(queueRows(queue, [], [], { a1: { phase: 'steering' } }).map(row => [row.text, row.phase, row.can]), [
    ['first', 'steering', []],
    ['second', 'queued', ['remove', 'steer']]
  ])
})

test('a steer whose answer was lost says so and offers nothing: asking again could steer it into another turn', () => {
  const [row] = queueRows([steerable('a1', null, 'first')], [], [], { a1: { phase: 'not_confirmed', answered: 3 } })
  assert.deepEqual([row.phase, row.can], ['not_confirmed', []])
})

test('a steer answered with the message waiting again wins over an older read that still says steering', () => {
  // The read was asked while the steer was on its way; Hermes put the message back and the
  // answer says so. `steersAfter` keeps only answers newer than the read on screen.
  const stale = [{ id: 'a1', key: null, text: 'first', state: 'steering', can: [] }]
  const [row] = queueRows(stale, [], [], { a1: { phase: 'queued', can: ['remove'], answered: 3 } })
  assert.deepEqual([row.phase, row.can], ['queued', ['remove']])
  // A lost answer says nothing of where the message is: the read's own word stands.
  assert.deepEqual(queueRows(stale, [], [], { a1: { phase: 'not_confirmed', answered: 3 } }).map(row => [row.phase, row.can]), [['steering', []]])
  const sent = { key: 'k-one', text: 'first', phase: 'sent', message: stale[0], answered: 2 }
  assert.deepEqual(queueRows([], [sent], [], { a1: { phase: 'queued', can: ['remove'], answered: 3 } }).map(row => [row.phase, row.can]), [['queued', ['remove']]])
})

test('a send this popup made that Hermes is steering lists as steering, not as gone', () => {
  const sent = { key: 'k-two', text: 'second', phase: 'sent', message: { id: 'a2', key: 'k-two', text: 'second', state: 'steering', can: [] }, answered: 5 }
  assert.deepEqual(queueRows([], [sent]), [{ key: 'k-two', id: 'a2', text: 'second', phase: 'steering', can: [] }])
})

test('what this popup knows of a steer gives way to the first chat read asked after its answer', () => {
  const steers = { a1: { phase: 'steering' }, a2: { phase: 'steering', answered: 4 }, a3: { phase: 'not_confirmed', answered: 6 } }
  assert.equal(steersAfter(steers, 4), steers, 'a read asked before the answers changes nothing')
  assert.deepEqual(steersAfter(steers, 5), { a1: { phase: 'steering' }, a3: { phase: 'not_confirmed', answered: 6 } })
  assert.deepEqual(steersAfter(steers, 7), { a1: { phase: 'steering' } }, 'one still on its way stays')
})

test('a steer answer shows where Hermes has the message then, at once', () => {
  const at = (state, can = []) => steerOutcome({ status: 'steering', message: { id: 'a1', key: null, text: 'first', state, can } })
  assert.deepEqual(at('steering'), { phase: 'steering' })
  // The turn ended before taking it: it waits in its place again, with what can be done there.
  assert.deepEqual(at('queued', ['remove']), { phase: 'queued', can: ['remove'], notice: "Hermes couldn't take it into this turn. It still waits." })
  // Already taken and settled, or running as its own turn: it is in the thread, not the list.
  assert.deepEqual(at('ended'), { phase: null, gone: true })
  assert.deepEqual(at('running'), { phase: null, gone: true })
  const stale = [steerable('a1', null, 'first')]
  assert.deepEqual(queueRows(stale, [], [], { a1: { phase: 'queued', can: ['remove'], answered: 3 } }).map(row => [row.phase, row.can]), [['queued', ['remove']]], 'over an older read')
  assert.deepEqual(steersAfter({ a1: { phase: 'queued', can: ['remove'], answered: 3 } }, 4), {}, 'a newer read takes over')
})

test('a Steer press names the turn its row was shown under, and a refusal that says where the row is now shows that at once', () => {
  // Sol round 3, T14. Hermes cannot be told which turn a steer is for, so the row carries the
  // turn the server offered it under and the press sends it back.
  const shown = { ...steerable('a1', null, 'first'), turn: 'adm-0:4' }
  const [row] = queueRows([shown], [])
  assert.equal(row.turn, 'adm-0:4')
  assert.deepEqual(steerBody(row, 'press-0001'), { action: 'steer', key: 'press-0001', turn: 'adm-0:4' })
  assert.deepEqual(steerBody(queueRows([waiting('a2', null, 'second')], [])[0], 'press-0002'), { action: 'steer', key: 'press-0002', turn: null })
  // That turn ended and another runs: refused, with the row as it is now (Steer under the new turn).
  const fresh = { id: 'a1', key: null, text: 'first', state: 'queued', can: ['remove', 'steer'], turn: 'adm-2:5' }
  const outcome = steerOutcome({ status: 'refused', reason: 'not_now', message: fresh })
  assert.deepEqual(outcome, { phase: 'queued', can: ['remove', 'steer'], turn: 'adm-2:5', notice: "Hermes couldn't take it into this turn. It still waits." })
  const [after] = queueRows([shown], [], [], { a1: { phase: outcome.phase, can: outcome.can, turn: outcome.turn, answered: 3 } })
  assert.deepEqual([after.phase, after.can, after.turn], ['queued', ['remove', 'steer'], 'adm-2:5'], 'over the older read on screen')
  // Nothing runs now: it waits with no Steer, and says so.
  assert.deepEqual(steerOutcome({ status: 'refused', reason: 'idle', message: { ...fresh, can: ['remove'], turn: undefined } }), {
    phase: 'queued',
    can: ['remove'],
    notice: 'Nothing is running to steer into. It runs next.'
  })
})

test('only Hermes taking it is a steer; no answer may have done it; a refusal says why in plain words', () => {
  const message = { id: 'a1', key: null, text: 'first', state: 'steering', can: [] }
  assert.deepEqual(steerOutcome({ status: 'steering', message }), { phase: 'steering' })
  assert.deepEqual(steerOutcome(null, new Error('Failed to fetch')), { phase: 'not_confirmed' })
  assert.deepEqual(steerOutcome({ status: 'refused', reason: 'unconfirmed' }), { phase: 'not_confirmed' })
  const said = reason => steerOutcome({ status: 'refused', reason })
  assert.deepEqual(said('gone'), { phase: null, gone: true, notice: 'That message is no longer waiting.' })
  assert.deepEqual(said('started'), { phase: null, notice: 'Hermes already started on that message.' })
  assert.deepEqual(said('not_now'), { phase: null, notice: "Hermes couldn't take it into this turn. It still waits." })
  assert.deepEqual(said('idle'), { phase: null, notice: 'Nothing is running to steer into. It runs next.' })
  assert.deepEqual(said('unsupported'), { phase: null, notice: 'Only plain text can be steered.' })
  assert.deepEqual(said('closed'), { phase: null, notice: "This task isn't taking messages now." })
  assert.deepEqual(said('unavailable'), { phase: null, notice: "Couldn't steer it. Try again." })
  assert.deepEqual(steerOutcome({ status: 'unavailable_owner' }), { phase: null, notice: "Couldn't steer it. Try again." })
  // Turned away before the route ran: nothing was steered.
  assert.deepEqual(steerOutcome(null, Object.assign(new Error('401: no session'), { statusCode: 401 })), { phase: null, notice: 'You were signed out.' })
  assert.deepEqual(steerOutcome(null, new Error('422: Unprocessable')), { phase: null, notice: "Couldn't steer it. Try again." })
})

test('the send and remove routes are the chat read scoped the same way', () => {
  const dest = { owner: 'o w', link: 'l', profile: 'work', occurrence: null }
  assert.equal(messagesPath(dest), '/task-links/o%20w/l/chat/messages?profile=work')
  assert.equal(messagesPath(dest, 'occ-2'), '/task-links/o%20w/l/chat/messages?profile=work&occurrence=occ-2')
  assert.equal(messagePath(dest, null, 'adm/1'), '/task-links/o%20w/l/chat/messages/adm%2F1?profile=work')
})

// -- Edit, and a send refused while Hermes is still starting (ticket 05) ---------------------

test('a send refused because Hermes is still starting is Not sent, says so, and has Retry and Remove', () => {
  const outbox = [{ key: 'k', text: 'hi', ...sendChange(sendOutcome({ status: 'refused', reason: 'not_yet' }), mark()) }]
  assert.deepEqual(queueRows([], outbox), [{ key: 'k', id: null, text: 'hi', phase: 'not_sent', can: ['retry', 'remove'], note: 'Hermes is still starting. Try again in a moment.' }])
  assert.equal(ROW_STATES.not_sent, 'Not sent')
  assert.equal(queueLabel(queueRows([], outbox), count => `${count} Queued`), '1 Not sent', 'never counted as queued')
  // It is the person's to send again: no read sends it or drops it, and a reopened popup has it.
  assert.equal(outboxAfter(outbox, { queue: [] }, mark()), outbox)
  assert.deepEqual(restoredOutbox({ taskId: 't', rows: outbox }, 't'), outbox)
  // Any other refusal has no words of its own under Not sent.
  assert.deepEqual(queueRows([], [{ key: 'j', text: 'yo', phase: 'not_sent', reason: 'closed' }]), [{ key: 'j', id: null, text: 'yo', phase: 'not_sent', can: ['retry', 'remove'] }])
})

test('only the states a message waits in on the server list as rows', () => {
  const listed = state => queueRows([{ id: 'a1', key: 'k', text: 'hi', state, can: [] }], []).length
  assert.deepEqual(['queued', 'steering', 'running', 'ended', 'waiting'].map(listed), [1, 1, 0, 0, 0])
  assert.deepEqual(Object.keys(ROW_STATES).sort(), ['not_confirmed', 'not_sent', 'sending', 'steering'])
})

test('an outbox kept by an older build comes back under the new state names', () => {
  const saved = { taskId: 't1', rows: [{ key: 'k', text: 'hi', phase: 'failed' }, { key: 'j', text: 'yo', phase: 'unconfirmed' }] }
  assert.deepEqual(restoredOutbox(saved, 't1').map(entry => entry.phase), ['not_sent', 'not_confirmed'])
})

test('only the server saying edited is an edit; no answer may have saved; a refusal says why', () => {
  const message = { id: 'a9', key: 'edit-1', text: 'Use blue', state: 'queued', can: ['edit', 'remove'] }
  assert.deepEqual(editOutcome({ status: 'edited', message }), { phase: 'edited', message })
  assert.deepEqual(editOutcome({ status: 'refused', reason: 'unconfirmed' }), { phase: 'not_confirmed' })
  assert.deepEqual(editOutcome(null, new Error('Failed to fetch')), { phase: 'not_confirmed' })
  assert.deepEqual(editOutcome(null, new Error('502: bad gateway')), { phase: 'not_confirmed' })
  const said = reason => editOutcome({ status: 'refused', reason })
  // It started, or left the queue: there is nothing left to edit.
  assert.deepEqual(said('started'), { phase: 'refused', notice: 'Hermes already started on that message.', over: true, gone: true })
  assert.deepEqual(said('gone'), { phase: 'refused', notice: 'That message is no longer waiting.', over: true, gone: true })
  assert.deepEqual(said('steering'), { phase: 'refused', notice: 'Hermes is already taking that message into this turn.', over: true, steering: true })
  assert.deepEqual(said('unsupported'), { phase: 'refused', notice: "That message can't be edited here.", over: true })
  assert.deepEqual(said('closed'), { phase: 'refused', notice: "This task isn't taking messages now.", over: true })
  // C7. The reread row says where the message is, whatever word the refusal came under: one
  // that still waits or is on its way into the turn has not left the queue.
  const now = (reason, state) => editOutcome({ status: 'refused', reason, message: { id: 'a1', key: null, text: 'first', state, can: [] } })
  const steering = { phase: 'refused', notice: 'Hermes is already taking that message into this turn.', over: true, steering: true }
  assert.deepEqual(now('started', 'steering'), steering)
  assert.deepEqual(now('steering', 'steering'), steering)
  const again = { phase: 'refused', notice: 'That message was on its way into the turn and waits again. Save the edit again.' }
  assert.deepEqual(now('started', 'queued'), again)
  assert.deepEqual(now('not_now', 'queued'), again)
  assert.deepEqual(now('started', 'running'), said('started'))
  assert.deepEqual(now('started', 'lost'), said('started'))
  assert.deepEqual(now('started', 'ended'), said('started'))
  // Nothing was sent: the edit stays open, to save again.
  assert.deepEqual(said('not_yet'), { phase: 'refused', notice: 'Hermes is still starting. Save the edit again in a moment.' })
  assert.deepEqual(said('conflict'), { phase: 'refused', notice: "Couldn't save the edit. Try again." })
  assert.deepEqual(editOutcome({ status: 'unavailable_owner' }), { phase: 'refused', notice: "Couldn't save the edit. Try again." })
  assert.deepEqual(editOutcome(null, Object.assign(new Error('401: no session'), { statusCode: 401 })), { phase: 'refused', notice: 'You were signed out.' })
})

// -- C8. What the box keeps ---------------------------------------------------------------------

/** A draft as the box holds one: its words and the files going with them. */
const draft = (text, files = []) => ({ text, files })

test('the box keeps an open edit with its key and words, and the drafts an edit pushed aside', () => {
  assert.equal(keptSay({ text: '', taskId: 't_1', rows: [] }), null)
  assert.deepEqual(keptSay({ text: 'a draft', taskId: 't_1', rows: [] }), { text: 'a draft', taskId: 't_1', rows: [] })
  const editing = { id: 'a1', rowKey: null, text: 'first', was: 'a draft', key: 'edit-1' }
  const kept = keptSay({ text: 'first, in blue', taskId: 't_1', rows: [], editing, parked: ['older'] })
  assert.deepEqual(kept, { text: 'a draft', taskId: 't_1', rows: [], edit: { id: 'a1', rowKey: null, text: 'first', key: 'edit-1', said: 'first, in blue' }, parked: ['older'] })
  assert.deepEqual(restoredEdit(kept, 't_1'), { id: 'a1', rowKey: null, text: 'first', was: draft('a draft'), key: 'edit-1', said: 'first, in blue' })
  assert.deepEqual(restoredParked(kept, 't_1'), [draft('older')])
  // Another task under the same reminder: none of it is that task's.
  assert.equal(restoredEdit(kept, 't_2'), null)
  assert.deepEqual(restoredParked(kept, 't_2'), [])
  // A save that is out, or unanswered, has one home: its own entry (keptFlight), which only its
  // request's answer settles (C29). The box keeps the draft from before it, and no second copy.
  for (const mark of [{ busy: true }, { unsure: true }]) {
    assert.deepEqual(keptSay({ text: 'first, in blue', taskId: 't_1', rows: [], editing: { ...editing, ...mark } }), { text: 'a draft', taskId: 't_1', rows: [] })
    assert.equal(keptSay({ text: 'first, in blue', taskId: 't_1', rows: [], editing: { ...editing, was: '', ...mark } }), null)
  }
  // C21: the words typed over it were cleared and the popup closed. It is still the open edit.
  const cleared = keptSay({ text: '', taskId: 't_1', rows: [], editing })
  assert.deepEqual(restoredEdit(cleared, 't_1'), { id: 'a1', rowKey: null, text: 'first', was: draft('a draft'), key: 'edit-1', said: '' })
  // Kept by an older build, or damaged: no edit, never a crash.
  for (const saved of [null, { taskId: 't_1', text: 'x', rows: [] }, { taskId: 't_1', edit: { id: 'a1' } }, { taskId: 't_1', edit: 'x', parked: 'y' }]) {
    assert.equal(restoredEdit(saved, 't_1'), null)
    assert.deepEqual(restoredParked(saved, 't_1'), [])
  }
})

// Fix round 2, C20: a save that is out is kept apart from the box's shared entry.
test('an unsettled save has its own entry, which another popup\'s draft cannot replace', () => {
  const editing = { id: 'a1', rowKey: null, text: 'first', was: 'a draft', key: 'edit-1' }
  assert.equal(flightKey('box', 'edit-1'), 'box:edit:edit-1')
  assert.ok(flightKey('box', 'edit-1').startsWith(flightKey('box')))
  // Open in the box and not yet saved: nothing is out, the shared entry has it.
  assert.equal(keptFlight({ text: 'first, in blue', taskId: 't_1', editing }), null)
  assert.equal(keptFlight({ text: 'a draft', taskId: 't_1' }), null)
  for (const mark of [{ busy: true }, { unsure: true }]) {
    const flight = keptFlight({ text: 'first, in blue', taskId: 't_1', editing: { ...editing, ...mark } })
    // `out`: the save's request has no answer yet (C29).
    assert.deepEqual(flight, { taskId: 't_1', id: 'a1', rowKey: null, text: 'first', key: 'edit-1', said: 'first, in blue', was: 'a draft', ...(mark.busy ? { out: true } : {}) })
    const edit = { id: 'a1', rowKey: null, text: 'first', key: 'edit-1', said: 'first, in blue', unsure: true }
    // The shared entry as the popup that saved left it.
    assert.deepEqual(restoredFlight([flight], { taskId: 't_1', text: 'a draft', rows: [] }, 't_1'), { edit: { ...edit, was: draft('a draft') }, parked: [] })
    // Another popup replaced it with its own draft: both drafts are kept, and the save too.
    assert.deepEqual(restoredFlight([flight], { taskId: 't_1', text: 'typed elsewhere', rows: [] }, 't_1'), { edit: { ...edit, was: draft('typed elsewhere') }, parked: [draft('a draft')] })
    // Or cleared it.
    assert.deepEqual(restoredFlight([flight], null, 't_1'), { edit: { ...edit, was: draft('a draft') }, parked: [] })
    // Another task under the same reminder: not that task's.
    assert.equal(restoredFlight([flight], null, 't_2'), null)
  }
  // Damaged entries: none, never a crash.
  assert.equal(restoredFlight([null, 'x', { taskId: 't_1', id: 'a1' }], null, 't_1'), null)
  // C29: only the request's own answer settles the entry. Saved, or over: nothing is left to
  // ask about. Anything else can be saved again, so the words and the key stay, no longer out.
  const out = keptFlight({ text: 'first, in blue', taskId: 't_1', editing: { ...editing, busy: true } })
  const { out: _, ...settled } = out
  assert.equal(flightAfter(out, editOutcome({ status: 'edited', message: { id: 'a9' } })), null)
  assert.equal(flightAfter(out, editOutcome({ status: 'refused', reason: 'started' })), null)
  assert.deepEqual(flightAfter(out, editOutcome(null, new Error('Failed to fetch'))), settled)
  assert.deepEqual(flightAfter(out, editOutcome({ status: 'refused', reason: 'unavailable' })), settled)
  assert.equal(flightAfter(null, editOutcome(null, new Error('Failed to fetch'))), null, 'dismissed meanwhile: not brought back')
})

// Ticket 07 round 2 (S4): a draft is its words and its files together. An edit sets it aside
// whole, and it comes back whole, never with its files on other words.
test('a draft with files is kept whole: set aside by an edit, parked, and with a save that is out', () => {
  const plan = { id: 'f1', kind: 'file', name: 'plan.md', size: 3, type: 'text/markdown' }
  const shot = { id: 'f2', kind: 'image', name: 'shot.png', size: 9, type: 'image/png' }
  const editing = { id: 'a1', rowKey: null, text: 'first', was: draft('a draft', [plan]), key: 'edit-1' }
  const parked = [draft('', [shot]), draft('older'), draft('')]
  const kept = keptSay({ text: 'first, in blue', taskId: 't_1', rows: [], editing, parked })
  // Kept as an older build reads it: the draft's words and files, and words alone where no file goes.
  assert.deepEqual(kept, { text: 'a draft', taskId: 't_1', rows: [], files: [plan], edit: { id: 'a1', rowKey: null, text: 'first', key: 'edit-1', said: 'first, in blue' }, parked: [{ text: '', files: [shot] }, 'older'] })
  assert.deepEqual(restoredEdit(kept, 't_1').was, draft('a draft', [plan]))
  assert.deepEqual(restoredParked(kept, 't_1'), [draft('', [shot]), draft('older')])
  // A draft of files alone, set aside: still kept.
  assert.deepEqual(keptSay({ text: 'x', taskId: 't_1', rows: [], editing: { ...editing, was: draft('', [shot]) } }), { text: '', taskId: 't_1', rows: [], files: [shot], edit: { id: 'a1', rowKey: null, text: 'first', key: 'edit-1', said: 'x' } })
  // A save that is out keeps the draft it set aside, files and all.
  const flight = keptFlight({ text: 'first, in blue', taskId: 't_1', editing: { ...editing, busy: true } })
  assert.deepEqual(flight.was, { text: 'a draft', files: [plan] })
  assert.deepEqual(restoredFlight([flight], kept, 't_1'), { edit: { id: 'a1', rowKey: null, text: 'first', key: 'edit-1', said: 'first, in blue', unsure: true, was: draft('a draft', [plan]) }, parked: [] })
  // Another popup's draft took the shared entry: both kept whole, also when only the files differ.
  assert.deepEqual(restoredFlight([flight], { taskId: 't_1', text: 'typed elsewhere', rows: [] }, 't_1').parked, [draft('a draft', [plan])])
  assert.deepEqual(restoredFlight([flight], { taskId: 't_1', text: 'a draft', rows: [] }, 't_1').parked, [draft('a draft', [plan])])
  assert.deepEqual(restoredFlight([flight], null, 't_1').edit.was, draft('a draft', [plan]))
  // Every file a draft holds keeps its bytes: the box's, the one set aside, the parked ones.
  assert.deepEqual(heldFiles({ files: [shot], editing, parked: [draft('', [shot]), 'an older build'] }).map(item => item.id), ['f2', 'f1', 'f2'])
  assert.deepEqual(heldFiles({ files: [] }), [])
  // Damaged entries: left out, never a crash.
  assert.deepEqual(restoredParked({ taskId: 't_1', parked: [null, 3, { files: 'x' }, { text: 'ok', files: [{ id: 7 }] }] }, 't_1'), [draft('ok')])
})

test('the header counts the rows that will be sent, and says how many were not when none will', () => {
  const queued = count => `${count} Queued`
  const row = phase => ({ key: phase, id: phase, text: 'Use red', phase, can: [] })
  assert.equal(queueLabel([], queued), '0 Queued')
  assert.equal(queueLabel(['queued', 'sending', 'steering'].map(row), queued), '3 Queued')
  assert.equal(queueLabel([row('queued'), row('not_sent'), row('not_confirmed')], queued), '1 Queued')
  for (const phase of ['not_sent', 'not_confirmed']) assert.equal(queueLabel([row(phase)], queued), '1 Not sent', phase)
  assert.equal(queueLabel([row('not_sent'), row('not_confirmed')], queued), '2 Not sent')
})

test("a Steer from the box whose send got no answer is owed once a chat read lists its message by the send's key", () => {
  const into = { turn: 'adm_1:3' }
  const outbox = [
    { key: 'k1', text: 'use the blue paint', phase: 'not_confirmed', steer: into },
    { key: 'k2', text: 'queued only', phase: 'not_confirmed' },
    { key: 'k3', text: 'still out', phase: 'sending', steer: into },
    { key: 'k4', text: 'answered', phase: 'sent', steer: into, message: { id: 'a4' } },
    { key: 'k5', text: 'refused', phase: 'not_sent', steer: into },
    { key: 'k6', text: 'already steering', phase: 'not_confirmed', steer: into }
  ]
  const queue = [
    { id: 'a1', key: 'k1', text: 'use the blue paint', state: 'queued', can: ['edit', 'steer', 'remove'] },
    { id: 'a2', key: 'k2', text: 'queued only', state: 'queued', can: ['edit', 'steer', 'remove'] },
    { id: 'a3', key: 'k3', text: 'still out', state: 'queued', can: [] },
    { id: 'a4', key: 'k4', text: 'answered', state: 'queued', can: [] },
    { id: 'a6', key: 'k6', text: 'already steering', state: 'steering', can: [] }
  ]
  assert.deepEqual(steersOwed(outbox, { queue }), [{ id: 'a1', key: 'k1', turn: 'adm_1:3' }], 'into the turn shown when Steer was pressed')
  assert.deepEqual(steersOwed(outbox, { queue: [] }), [], 'not listed: Retry stays, and keeps the steer')
  assert.deepEqual(steersOwed(outbox, null), [])
})

// Ticket 09: Redirect is a send with its own intent, tied to the turn the popup showed.
test('a Redirect names its turn on every ask, and Hermes taking it leaves nothing waiting', () => {
  assert.deepEqual(sendBody({ key: 'k1', text: 'Use red', phase: 'sending' }), { key: 'k1', text: 'Use red' })
  assert.deepEqual(sendBody({ key: 'k1', text: 'Use red', phase: 'not_confirmed', redirect: { turn: 'adm_1:3' } }), { key: 'k1', text: 'Use red', intent: 'redirect', turn: 'adm_1:3' })
  assert.deepEqual(sendBody({ key: 'k1', text: 'Use red', redirect: {} }), { key: 'k1', text: 'Use red', intent: 'redirect', turn: null })
  const redirect = { key: 'k1', text: 'Use red', turn: 'adm_1:3' }
  assert.deepEqual(sendOutcome({ status: 'redirected', redirect }), { phase: 'redirected' })
  assert.equal(sendChange({ phase: 'redirected' }, 4), null)
  const outbox = [{ key: 'k1', text: 'Use red', phase: 'sending', redirect: { turn: 'adm_1:3' } }, { key: 'k2', text: 'Two coats', phase: 'sending' }]
  assert.deepEqual(outboxWith(outbox, 'k1', sendChange({ phase: 'redirected' }, 4)), [outbox[1]])
  // Into the queue instead: the usual sent row.
  const message = { id: 'a1', key: 'k1', text: 'Use red', state: 'queued', can: ['remove'] }
  assert.deepEqual(sendOutcome({ status: 'sent', message }), { phase: 'sent', message })
  // No answer, or no receipt yet: a row to Retry with the same key and turn, never a resend.
  assert.deepEqual(sendOutcome({ status: 'refused', reason: 'unconfirmed' }), { phase: 'not_confirmed', reason: 'unconfirmed' })
  assert.deepEqual(sendOutcome({ status: 'redirected' }), { phase: 'not_sent', reason: 'redirected' }, 'an answer without its redirect is no receipt')
  // A popup closed mid-press keeps the turn for Retry.
  assert.deepEqual(restoredOutbox({ taskId: 't1', rows: [outbox[0]] }, 't1'), [{ ...outbox[0], phase: 'not_confirmed' }])
})

test('send, edit and steer agree on rejected requests and lost answers', () => {
  for (const action of [sendOutcome, editOutcome, steerOutcome]) {
    for (const error of [new Error('504: timeout'), { statusCode: 500 }, new Error('offline')]) {
      assert.equal(action(null, error).phase, 'not_confirmed')
    }
    for (const error of [new Error('401: signed out'), { statusCode: '422' }]) {
      assert.equal(action(null, error).phase, action === sendOutcome ? 'not_sent' : action === editOutcome ? 'refused' : null)
    }
  }
})
