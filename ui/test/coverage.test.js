import assert from 'node:assert/strict'
import { test } from 'node:test'

import { boardCoverage, isListFailure, noticeText } from '../src/lib/coverage.js'
import { deriveView } from '../src/lib/state.js'

const COLUMNS = ['To do', 'Ready for Agent', 'In progress', 'Needs you', 'Done']
const LISTS = [
  { id: 'a', title: 'RK Test' },
  { id: 'b', title: 'RK Test 2' }
]
const card = { id: 'c1', owner: 'human', column: 'To do', imported_ready: false, source: { title: 'Milk', calendarId: 'a' } }

function board(status, overrides = {}) {
  return {
    status,
    error: null,
    columns: COLUMNS,
    setup: { selected_list_ids: ['a', 'b'], stage: 'preview' },
    lists: LISTS,
    cards: [card],
    observed_at: '2026-12-02T15:14:00+00:00',
    ...overrides
  }
}

test('a current read is complete and names nothing', () => {
  const view = deriveView({ preview: board('ready') })
  assert.deepEqual(boardCoverage(view), { missingLists: [], complete: true })
  const empty = deriveView({ preview: board('empty_list', { cards: [] }) })
  assert.deepEqual(boardCoverage(empty), { missingLists: [], complete: true })
})

test('the first read of a visit is still running, not missing a list', () => {
  const view = deriveView({ setup: board('stale'), previewPending: true })
  assert.equal(view.notice.kind, 'checking')
  assert.deepEqual(boardCoverage(view), { missingLists: [], complete: true })
})

test('a failed read leaves every selected list out, by name', () => {
  const one = deriveView({ preview: board('stale', { setup: { selected_list_ids: ['b'], stage: 'preview' }, error: { code: 'failed' } }) })
  assert.deepEqual(boardCoverage(one), { missingLists: ['RK Test 2'], complete: false })
  const both = deriveView({ preview: board('stale', { error: { code: 'uncertain' } }) })
  assert.deepEqual(boardCoverage(both), { missingLists: ['RK Test', 'RK Test 2'], complete: false })
})

test('a gone list is the one missing, named from lists seen earlier', () => {
  // The read answers with the lists as they are now, which no longer have it.
  const view = deriveView({ preview: board('stale', { lists: [LISTS[0]], error: { code: 'list_unavailable' } }) })
  assert.equal(view.notice.kind, 'list_unavailable')
  assert.deepEqual(boardCoverage(view, LISTS), { missingLists: ['RK Test 2'], complete: false })
  // No saved name: still incomplete, just unnamed.
  assert.deepEqual(boardCoverage(view, []), { missingLists: [], complete: false })
  // A new choice naming a gone list is refused with the old selection, which is all still there.
  const refused = deriveView({ preview: board('stale', { error: { code: 'list_unavailable' } }) })
  assert.deepEqual(boardCoverage(refused, LISTS), { missingLists: [], complete: false })
})

test('a board Hermes or Reminders could not answer for is incomplete too', () => {
  const unreachable = deriveView({ preview: board('ready'), previewError: { kind: 'unavailable_host' } })
  assert.equal(boardCoverage(unreachable).complete, false)
  const denied = deriveView({ preview: board('access_denied', { error: { code: 'access_denied' } }) })
  assert.equal(boardCoverage(denied).complete, false)
})

test('a successful Retry clears it', () => {
  const failed = deriveView({ preview: board('stale', { error: { code: 'failed' } }) })
  assert.equal(boardCoverage(failed).complete, false)
  const reread = deriveView({ preview: board('ready', { observed_at: '2026-12-02T15:20:00+00:00' }) })
  assert.equal(reread.notice, null)
  assert.deepEqual(boardCoverage(reread), { missingLists: [], complete: true })
})

test('the notice names the lists a failed read left out, once', () => {
  const at = '3:14 PM'
  const failed = { kind: 'refresh_failed', code: 'failed' }
  assert.equal(noticeText(failed, { missingLists: ['RK Test 2'], complete: false }, at), "Couldn't load RK Test 2. Showing reminders from 3:14\u00a0PM.")
  assert.equal(noticeText(failed, { missingLists: ['RK Test', 'RK Test 2'], complete: false }, at), "Couldn't load RK Test, RK Test 2. Showing reminders from 3:14\u00a0PM.")
  const gone = { kind: 'list_unavailable', code: 'list_unavailable' }
  assert.equal(noticeText(gone, { missingLists: ['Home'], complete: false }, at), "Couldn't find Home. Showing reminders from 3:14\u00a0PM.")
  // Every space in the time holds, whatever the locale puts there; the rest of the line still wraps.
  const text = noticeText(gone, { missingLists: ['Home'], complete: false }, 'Dec 3, 7:30\u202fPM')
  assert.ok(text.endsWith('from Dec\u00a03,\u00a07:30\u00a0PM.'))
  assert.ok(text.startsWith("Couldn't find Home. Showing"))
})

test('a notice with no list name, or a cause that is not a list, keeps its own line', () => {
  const at = '3:14 PM'
  assert.equal(noticeText({ kind: 'list_unavailable' }, { missingLists: [], complete: false }, at), 'A selected list is gone. Showing reminders from 3:14\u00a0PM.')
  assert.equal(noticeText({ kind: 'unavailable_host' }, { missingLists: ['RK Test'], complete: false }, at), "Can't reach Hermes. Showing reminders from 3:14\u00a0PM.")
  assert.equal(noticeText({ kind: 'checking' }, { missingLists: [], complete: true }, at), 'Checking Reminders…')
})

test('list names are shown as written', () => {
  assert.equal(noticeText({ kind: 'refresh_failed' }, { missingLists: ['$& Bills'], complete: false }, 'earlier'), "Couldn't load $& Bills. Showing reminders from earlier.")
  assert.equal(noticeText({ kind: 'refresh_failed' }, { missingLists: ['{time} sheet'], complete: false }, 'earlier'), "Couldn't load {time} sheet. Showing reminders from earlier.")
})

test('only list read failures offer Retry', () => {
  assert.equal(isListFailure({ kind: 'refresh_failed' }), true)
  assert.equal(isListFailure({ kind: 'list_unavailable' }), true)
  assert.equal(isListFailure({ kind: 'unavailable_host' }), false)
  assert.equal(isListFailure({ kind: 'access_denied' }), false)
  assert.equal(isListFailure(null), false)
})
