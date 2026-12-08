import assert from 'node:assert/strict'
import test from 'node:test'

import { chatCard } from '../src/lib/chat-card.js'
import { agentState } from '../src/lib/placement.js'
import { LIST_NEUTRAL, listColorToken } from '../src/theme/list-color.js'

const SCHOOL = { id: 'cal-school', title: 'School', color: '#FF9500' }
const source = { id: 'rem-1', calendarId: 'cal-school', calendarTitle: 'School' }
const entry = (state, extra = {}) => ({
  task_id: 't1',
  occurrence_id: 'one-off-1',
  state,
  required_action: null,
  guard: { status: 'active', source },
  history: { task: { title: 'Write the history essay' } },
  ...extra
})
const feed = (...tasks) => ({ status: 'ok', cursor: 3, events: [], tasks })
const setup = { lists: [SCHOOL], cards: [] }
const match = (queue = null) => ({ task_id: 't1', queue })

test('an ordinary chat, an unread feed or a task the feed no longer lists shows no card', () => {
  assert.equal(chatCard({ task_id: null, queue: null }, feed(entry('active')), setup), null)
  assert.equal(chatCard(null, feed(entry('active')), setup), null)
  assert.equal(chatCard(match(), { status: 'failed' }, setup), null)
  assert.equal(chatCard(match(), undefined, setup), null)
  assert.equal(chatCard(match(), feed(entry('active', { task_id: 't2' })), setup), null)
})

test("a task's chat shows its title and state in the board's own words", () => {
  const shown = state => {
    const card = chatCard(match(), feed(entry(state)), setup)
    return [card.title, card.agent.label, card.agent.tone]
  }
  assert.deepEqual(shown('active'), ['Write the history essay', 'Working', 'running'])
  assert.deepEqual(shown('question'), ['Write the history essay', 'Answer Hermes', 'attention'])
  assert.deepEqual(shown('result'), ['Write the history essay', 'Review result', 'attention'])
  assert.deepEqual(shown('failed'), ['Write the history essay', 'Failed', 'danger'])
  assert.deepEqual(shown('stopped'), ['Write the history essay', 'Stopped', 'muted'])
  assert.deepEqual(shown('done'), ['Write the history essay', 'Accepted', 'done'])
})

test('the card opens the same task and occurrence the feed names', () => {
  const card = chatCard(match(), feed(entry('result')), setup)
  assert.equal(card.taskId, 't1')
  assert.equal(card.occurrenceId, 'one-off-1')
})

test('a queued task reads as its board card does, from the same queue', () => {
  const answered = [{ task_id: 't1', reason: 'board_capacity', resumed: true }]
  const behind = [{ task_id: 't0', reason: 'board_capacity', resumed: true }, ...answered]
  const label = queue => chatCard(match(queue), feed(entry('ready')), setup).agent.label
  assert.equal(label(answered), 'Up next')
  assert.equal(label(behind), 'Waiting for a free slot')
  assert.equal(label(null), 'Queued') // admission refused the store: the board has no queue either
  for (const queue of [answered, behind]) {
    const live = entry('ready')
    const board = agentState({ task_id: 't1', status: 'ready', guard: live.guard }, { queue }, live)
    assert.equal(label(queue), board.label)
  }
})

test("the list shows by name with its color's dot", () => {
  assert.deepEqual(chatCard(match(), feed(entry('active')), setup).list, { name: 'School', dot: listColorToken('#FF9500') })
  // A list the saved setup no longer has keeps the name the reminder carried, with a neutral dot.
  assert.deepEqual(chatCard(match(), feed(entry('active')), { lists: [], cards: [] }).list, { name: 'School', dot: LIST_NEUTRAL })
  assert.deepEqual(chatCard(match(), feed(entry('active')), null).list, { name: 'School', dot: LIST_NEUTRAL })
})

test("a repeating reminder's occurrence takes its list from its /occurrences row", () => {
  // An occurrence's guard carries only its state (occurrence.py); its row names the reminder.
  const occurrence = entry('active', { occurrence_id: 'occ-1', guard: { status: 'active' } })
  const occurrences = { status: 'ok', tasks: [{ key: 'occ-1', task_id: 't1', expected: source, source }] }
  const school = { name: 'School', dot: listColorToken('#FF9500') }
  assert.deepEqual(chatCard(match(), feed(occurrence), setup, occurrences).list, school)
  const expectedOnly = { status: 'ok', tasks: [{ key: 'occ-1', task_id: 't1', expected: source }] }
  assert.deepEqual(chatCard(match(), feed(occurrence), setup, expectedOnly).list, school)
  // Not read yet, failed, or no row for this task: no list row.
  assert.equal(chatCard(match(), feed(occurrence), setup).list, null)
  assert.equal(chatCard(match(), feed(occurrence), setup, { status: 'attention' }).list, null)
  assert.equal(chatCard(match(), feed(occurrence), setup, { status: 'ok', tasks: [{ key: 'x', task_id: 't9', source }] }).list, null)
})

test("a finished occurrence keeps its own reminder, not the next occurrence's under the same id", () => {
  const done = entry('done', { occurrence_id: 'occ-1', guard: { status: 'done' } })
  const occurrences = { status: 'ok', tasks: [{ key: 'occ-1', task_id: 't1', source: { ...source, title: 'Water the plants' } }] }
  const next = { ...source, title: 'Water the plants and the herbs', calendarId: 'cal-home', calendarTitle: 'Home' }
  const card = chatCard(match(), feed(done), { lists: [SCHOOL], cards: [{ id: 'c1', source: next }] }, occurrences)
  assert.equal(card.title, 'Water the plants')
  assert.deepEqual(card.list, { name: 'School', dot: listColorToken('#FF9500') })
})

test("a renamed reminder reads as its board card does, not as the task's first title", () => {
  const renamed = { ...source, title: 'Write the revised history essay' }
  const saved = { lists: [SCHOOL], cards: [{ id: 'c1', source: renamed }] }
  assert.equal(chatCard(match(), feed(entry('active')), saved).title, 'Write the revised history essay')
  const occurrence = entry('active', { occurrence_id: 'occ-1', guard: { status: 'active' } })
  const occurrences = { status: 'ok', tasks: [{ key: 'occ-1', task_id: 't1', source: renamed }] }
  assert.equal(chatCard(match(), feed(occurrence), setup, occurrences).title, 'Write the revised history essay')
})

test('a renamed occurrence reads as its board card does; the next occurrence never lends its title', () => {
  const due = '2026-12-07T09:00:00Z'
  const claimed = { ...source, title: 'Water the plants', due, rules: [{ frequency: 'weekly' }] }
  const occurrence = entry('active', { occurrence_id: 'occ-1', guard: { status: 'paused', source: claimed } })
  const rows = [{ key: 'occ-1', task_id: 't1', source: claimed }]
  const renamed = { ...claimed, title: 'Water the plants and the herbs' }
  const read = current => ({ status: 'ok', tasks: rows, current })
  assert.equal(chatCard(match(), feed(occurrence), setup, read([renamed])).title, 'Water the plants and the herbs')
  // The reminder moved on to its next occurrence: this one keeps the title it ran under.
  const next = { ...renamed, due: '2026-12-14T09:00:00Z' }
  assert.equal(chatCard(match(), feed(occurrence), setup, read([next])).title, 'Water the plants')
  assert.equal(chatCard(match(), feed(occurrence), setup, read(undefined)).title, 'Water the plants')
})

test('a renamed occurrence matches on its due date parts, as Reminders sends them', () => {
  // Each read parses its own copy: equal dates are never the same object.
  const due = () => ({ year: 2026, month: 12, day: 7, hour: 9, minute: 0, second: null, timeZone: 'America/New_York', calendar: 'gregorian', isLeapMonth: null })
  const claimed = { ...source, title: 'Water the plants', due: due(), rules: [{ frequency: 0 }] }
  const occurrence = entry('active', { occurrence_id: 'occ-1', guard: { status: 'paused', source: claimed } })
  const read = current => ({ status: 'ok', tasks: [{ key: 'occ-1', task_id: 't1', source: claimed }], current })
  const renamed = { ...claimed, title: 'Water the plants and the herbs', due: due() }
  assert.equal(chatCard(match(), feed(occurrence), setup, read([renamed])).title, 'Water the plants and the herbs')
  const next = { ...renamed, due: { ...due(), day: 14 } }
  assert.equal(chatCard(match(), feed(occurrence), setup, read([next])).title, 'Water the plants')
})

test('the title reads as the board card names it: without its Agent label, or untitled', () => {
  const titled = title => chatCard(match(), feed(entry('active', { history: { task: { title } } })), setup).title
  assert.equal(titled('[Agent · Ready] Write the history essay'), 'Write the history essay')
  assert.equal(titled('[Agent] Write the history essay'), 'Write the history essay')
  assert.equal(chatCard(match(), feed(entry('active', { history: {} })), setup).title, 'Untitled task')
})

test('a failed attempt reads as its board card does: the retry it needs', () => {
  const failed = entry('failed', { required_action: 'retry', recovery: { action: 'retry', run_id: 3 } })
  const card = chatCard(match(), feed(failed), setup)
  assert.deepEqual([card.agent.label, card.agent.tone], ['Needs a retry', 'danger'])
  const board = agentState({ task_id: 't1', status: 'failed', guard: failed.guard }, null, failed)
  assert.equal(card.agent.label, board.label)
})
