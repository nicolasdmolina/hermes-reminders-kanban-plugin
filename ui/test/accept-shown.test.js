import assert from 'node:assert/strict'
import test from 'node:test'

import { acceptRequest } from '../src/lib/occurrences.js'
import { submissionOutcome, taskView } from '../src/lib/task-link.js'

// Gate review at d7ce2e94: Accept names the result on screen, so a newer one is never accepted
// unseen. The board answers conflict, and the conversation reads the task again (no Retry).

const resolved = (state, extra = {}) => ({ status: 'resolved', state, binding: { task: 't1', profile: 'default' }, actions: ['accept'], result: 'Blue', attempts: [], comments: [], ...extra })

test('the task view keeps the run whose result it shows, only while that result is on review', () => {
  assert.equal(taskView(resolved('result', { result_run: 7 })).resultRun, 7)
  assert.equal(taskView(resolved('done', { result_run: 7 })).resultRun, null)
  assert.equal(taskView(resolved('result')).resultRun, null)
})

test('every Accept route carries the result on screen', async () => {
  const oneOff = { status: 'ok', tasks: [{ task_id: 't_o', expected: { id: 'O' } }] }
  const occ = { status: 'ok', tasks: [{ task_id: 't_k', key: 'k1' }] }
  const api = { get: async path => (path === '/delegation' ? oneOff : occ) }
  assert.deepEqual(await acceptRequest(api, 't_o', { task: { task_id: 't_o', expected: { id: 'O' } }, shown: 7 }),
    ['/delegation/actions', { action: 'accept', expected: { id: 'O' }, run_id: 7 }])
  assert.deepEqual(await acceptRequest(api, 't_k', { occurrence: { key: 'k1', review: true }, occurrenceTaskId: 't_k', shown: 7 }),
    ['/occurrences/actions', { action: 'accept', occurrence_id: 'k1', run_id: 7 }])
  assert.deepEqual(await acceptRequest(api, 't_o', { shown: 7 }),
    ['/delegation/actions', { action: 'accept', expected: { id: 'O' }, run_id: 7 }])
  assert.deepEqual(await acceptRequest(api, 't_k', { shown: 7 }),
    ['/occurrences/actions', { action: 'accept', occurrence_id: 'k1', run_id: 7 }])
})

test('a newer result refuses Accept without Retry and reads the task again', () => {
  const outcome = submissionOutcome({ status: 'conflict', reason: 'result_changed' }, 'accept', 't1')
  assert.equal(outcome.kind, 'changed')
  assert.equal(outcome.reread, true)
})
