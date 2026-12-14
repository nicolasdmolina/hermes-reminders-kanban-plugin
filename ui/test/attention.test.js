import assert from 'node:assert/strict'
import test from 'node:test'

import {
  awaitsNewerRun,
  cardShows,
  consumeFeed,
  isOccurrenceTask,
  latestRun,
  needsYouCount,
  notificationFor,
  openKind,
  openRequestOf,
  showsTask,
  slotRun,
  sourceIdOf,
  openTarget,
  readFailure,
  SEEN_LIMIT,
  waitingGroups,
  withCardTones,
  waitingTasks
} from '../src/lib/attention.js'
import { agentState } from '../src/lib/placement.js'
import { taskLinkOf } from '../src/lib/task-link.js'

const destination = (link, owner = 'own1') => ({ owner_id: owner, link_id: link, url: `https://mac.example/reminders?owner=${owner}&link=${link}` })
const task = (id, required, token, extra = {}) => ({
  task_id: id,
  required_action: required,
  attention: token ? { token, kind: required === 'reply' ? 'question' : 'result', task_id: id, payload: extra.payload ?? {} } : null,
  destination: destination(`l_${id}`),
  history: { task: { title: extra.title ?? `Task ${id}` }, summary: extra.summary ?? null }
})
const event = (id, taskId, kind, token, payload = {}) => ({ id, task_id: taskId, kind, token, payload })
const feed = (events, tasks, cursor = Math.max(0, ...events.map(e => e.id)), count) => ({
  status: 'ok',
  cursor,
  events,
  tasks,
  needs_you_count: count ?? tasks.filter(t => t.required_action).length
})

test('a first read starts at the cursor and notifies nothing, even for waiting questions', () => {
  const read = feed([event(1, 't1', 'question', 'o1:10')], [task('t1', 'reply', 'o1:10')])
  const { state, notify } = consumeFeed(null, read)
  assert.deepEqual(notify, [])
  assert.deepEqual(state, { cursor: 1, seen: ['o1:10'] })
})

test('a new question or result notifies once; the same read again (reconnect, replay) does not', () => {
  const start = { cursor: 1, seen: ['o1:10'] }
  const read = feed(
    [event(2, 't2', 'question', 'o2:20', { reason: 'Blue or green?' }), event(3, 't3', 'result', 'o3:30')],
    [task('t2', 'reply', 'o2:20'), task('t3', 'review', 'o3:30')]
  )
  const first = consumeFeed(start, read)
  assert.deepEqual(first.notify.map(e => e.token), ['o2:20', 'o3:30'])
  assert.equal(first.state.cursor, 3)
  // The client asks with after=cursor; a host that replays anyway (same ids, same tokens) is quiet.
  assert.deepEqual(consumeFeed(first.state, read).notify, [])
  // A second window holding the older state but sharing the saved tokens is quiet too.
  assert.deepEqual(consumeFeed({ cursor: 1, seen: first.state.seen }, read).notify, [])
})

test('an event that is no longer the task’s current attention never notifies', () => {
  const read = feed(
    [event(5, 't1', 'question', 'o1:50'), event(6, 't1', 'result', 'o1:60')],
    // Answered question then a result: only the result is still waiting.
    [task('t1', 'review', 'o1:60')]
  )
  assert.deepEqual(consumeFeed({ cursor: 4, seen: [] }, read).notify.map(e => e.token), ['o1:60'])
  // Already answered and running: nothing is waiting, nothing notifies.
  assert.deepEqual(consumeFeed({ cursor: 4, seen: [] }, feed([event(5, 't1', 'question', 'o1:50')], [task('t1', null, null)])).notify, [])
})

test('only questions and results notify; a reset journal starts over quietly', () => {
  const odd = feed([event(2, 't1', 'progress', 'o1:20')], [{ ...task('t1', 'reply', 'o1:20') }])
  assert.deepEqual(consumeFeed({ cursor: 1, seen: [] }, odd).notify, [])
  const reset = feed([event(1, 't9', 'question', 'o9:1')], [task('t9', 'reply', 'o9:1')], 1)
  const after = consumeFeed({ cursor: 40, seen: ['x'] }, reset)
  assert.deepEqual(after.notify, [])
  assert.deepEqual(after.state, { cursor: 1, seen: ['o9:1'] })
})

test('a failed or setup-required read changes nothing', () => {
  const stored = { cursor: 3, seen: ['a'] }
  assert.equal(consumeFeed(stored, { status: 'setup_required' }).state, stored)
  assert.deepEqual(consumeFeed(stored, null).notify, [])
})

test('remembered tokens are capped, newest kept', () => {
  const events = Array.from({ length: SEEN_LIMIT + 5 }, (_, i) => event(i + 1, 't1', 'question', `o:${i + 1}`))
  const { state } = consumeFeed({ cursor: 0, seen: [] }, feed(events, []))
  assert.equal(state.seen.length, SEEN_LIMIT)
  assert.equal(state.seen.at(-1), `o:${SEEN_LIMIT + 5}`)
})

test('waiting tasks: every required action, requests oldest first, matched to a card by reminder or link', () => {
  const read = feed([], [task('t1', 'review', 'o1:90'), task('t2', 'retry', null), task('t3', 'reply', 'o3:40', { title: 'Pick a color' })], 0, 3)
  const waiting = waitingTasks(read)
  assert.deepEqual(waiting.map(w => [w.taskId, w.kind, w.short]), [['t3', 'question', 'Answer Hermes'], ['t1', 'result', 'Review result'], ['t2', 'failed', 'Failed']])
  assert.equal(waiting[0].title, 'Pick a color')
  assert.equal(needsYouCount(read), 3)
  assert.equal(cardShows(read.tasks[0], { id: 'r_x' }, { owner: 'own1', link: 'l_t1' }), true)
  assert.equal(cardShows(waiting[1], { id: 'r_x' }, { owner: 'own1', link: 'l_t1' }), true)
  // Nothing waiting: no entries.
  assert.deepEqual(waitingTasks(feed([], [task('t9', null, null)])), [])
  assert.equal(cardShows(read.tasks[0], { id: 'r_x' }, { owner: 'other', link: 'l_t1' }), false)
  assert.equal(cardShows(read.tasks[0], null, null), false)
  // Before the board rereads the notes the link was written to, the reminder id still matches.
  const guarded = feed([], [{ ...task('t5', 'reply', 'o5:5'), guard: { status: 'active', source_id: 'r_5' } }])
  assert.equal(cardShows(guarded.tasks[0], { id: 'r_5' }, null), true)
  assert.equal(cardShows(guarded.tasks[0], { id: 'r_6' }, null), false)
  assert.equal(needsYouCount({ status: 'setup_required' }), 0)
})

test('a result that becomes held after "Result ready" went out is announced again, as held (Sol round 3, T11)', () => {
  const why = 'You steered a message in while Hermes was working, so its result may not cover it. Retry to get a result that does.'
  const plain = { ...task('t1', 'review', 'o1:5', { title: 'Paint the fence', payload: { summary: 'Painted it blue.' } }), state: 'result' }
  const held = { ...plain, required_action: 'retry', accept_refused: { reason: why, kind: 'retry', run_id: 4 } }
  const result = event(5, 't1', 'result', 'o1:5', { summary: 'Painted it blue.' })
  const became = { ...event(6, 't1', 'result_held', 'o1:5:held'), result: 'o1:5', reason: why }
  const first = consumeFeed({ cursor: 4, seen: [] }, feed([result], [plain]))
  assert.deepEqual(first.notify.map(e => e.token), ['o1:5'])
  assert.equal(notificationFor(first.notify, feed([result], [plain])).title, 'Result ready · Paint the fence')
  // The result's token was consumed; the held event is its own, and says what the card says.
  const read = feed([became], [held])
  const second = consumeFeed(first.state, read)
  assert.deepEqual(second.notify.map(e => e.token), ['o1:5:held'])
  const note = notificationFor(second.notify, read)
  assert.deepEqual([note.title, note.body, note.taskId, note.count], ['Needs a retry · Paint the fence', why, 't1', 1])
  // It carries the result it is about, so a toast kept waiting is shown only for that result.
  assert.equal(note.held, 'o1:5')
  assert.deepEqual(consumeFeed(second.state, read).notify, [])
  // Held from its first read: both events arrive at once and it is one notification, not two.
  const both = consumeFeed({ cursor: 4, seen: [] }, feed([result, became], [held]))
  assert.deepEqual(both.notify.map(e => e.token), ['o1:5'])
  const arrived = notificationFor(both.notify, feed([result, became], [held]))
  assert.deepEqual([arrived.title, arrived.held], ['Needs a retry · Paint the fence', 'o1:5'])
  // Quiet once the result it was about is gone (Retry was pressed, a new result came) or no longer held.
  assert.deepEqual(consumeFeed(first.state, feed([became], [{ ...plain, attention: { ...plain.attention, token: 'o1:9' } }])).notify, [])
  assert.deepEqual(consumeFeed(first.state, feed([became], [plain])).notify, [])
})

test('a result held for Retry is named as its card names it, with its reason, in the menu and the notification', () => {
  const why = 'You steered a message in while Hermes was working, so its result may not cover it. Retry to get a result that does.'
  const held = { ...task('t1', 'retry', 'o1:5', { title: 'Paint the fence', payload: { summary: 'Painted it blue.' } }), state: 'result', accept_refused: { reason: why, kind: 'retry', run_id: 4 } }
  const read = feed([event(5, 't1', 'result', 'o1:5', { summary: 'Painted it blue.' })], [held])
  const [entry] = waitingTasks(read)
  assert.deepEqual([entry.label, entry.short, entry.reason], ['Needs a retry', 'Needs a retry', why])
  assert.deepEqual(waitingGroups([entry]).map(group => group.label), ['Needs a retry'])
  // Never "Result ready": Accept is not offered, and the summary is not what the person must know.
  const note = notificationFor(read.events, read)
  assert.deepEqual([note.title, note.body], ['Needs a retry · Paint the fence', why])
  // A newer message outran the result: the card's other name for it.
  const stale = { ...held, accept_refused: { reason: 'Hermes answered a newer message after this result.', kind: 'stale' } }
  assert.deepEqual([waitingTasks(feed([], [stale]))[0].label, waitingTasks(feed([], [stale]))[0].reason], ['New message since', stale.accept_refused.reason])
  assert.equal(notificationFor(read.events, feed(read.events, [stale])).title, 'New message since · Paint the fence')
  // An ordinary result and an ordinary failed attempt keep their names, and carry no reason.
  const plain = feed(read.events, [{ ...task('t1', 'review', 'o1:5', { title: 'Paint the fence' }), state: 'result' }, { ...task('t2', 'retry', null), state: 'failed' }], 5, 2)
  assert.deepEqual(waitingTasks(plain).map(w => [w.label, w.reason ?? null]), [['Result ready', null], ['Stopped before finishing', null]])
  assert.equal(notificationFor(read.events, plain).title, 'Result ready · Paint the fence')
})

test('a notification says a formatted result in plain words, without its Markdown marks', () => {
  const read = feed([], [task('t2', 'review', 'o2:2', { title: 'Compare paints' })])
  const summary = '## Paint comparison\n\nI compared **three** paints.\n\n- Harbor Coat\n- Northline\n\n| Brand | Price |\n| --- | --- |\n| Everdry | $55 |'
  assert.equal(notificationFor([event(2, 't2', 'result', 'o2:2', { summary })], read).body, 'Paint comparison I compared three paints. Harbor Coat Northline Brand Price Everdry $55')
})

test('a notification reads a result cut inside a link from the whole result, as its words', () => {
  const full = `[The paint guide](https://example.com/${'a'.repeat(420)}) has the numbers.`
  const read = feed([], [task('t2', 'review', 'o2:2', { title: 'Compare paints', summary: full })])
  assert.equal(notificationFor([event(2, 't2', 'result', 'o2:2', { summary: full.slice(0, 400) })], read).body, 'The paint guide has the numbers.')
})

test('one event is named; several become one notification that opens the oldest', () => {
  const read = feed([], [task('t1', 'reply', 'o1:1', { title: 'Choose a color' }), task('t2', 'review', 'o2:2', { title: 'Write the flyer' })])
  const one = notificationFor([event(1, 't1', 'question', 'o1:1', { reason: 'Blue or green?' })], read)
  assert.deepEqual(one, { title: 'Hermes has a question · Choose a color', body: 'Blue or green?', taskId: 't1', occurrenceId: null, count: 1 })
  const result = notificationFor([event(2, 't2', 'result', 'o2:2', { summary: 'Made it blue.' })], read)
  assert.equal(result.title, 'Result ready · Write the flyer')
  assert.equal(result.body, 'Made it blue.')
  const both = notificationFor([event(1, 't1', 'question', 'o1:1'), event(2, 't2', 'result', 'o2:2')], read)
  // It names every task it covers, so a toast for it can take the place of each one's older toast.
  assert.deepEqual(both, { title: '2 tasks need you', body: 'Choose a color, Write the flyer', taskId: 't1', taskIds: ['t1', 't2'], occurrenceId: null, count: 2 })
  assert.equal(notificationFor([], read), null)
})

test('the open-task request in a notification\'s activate path', () => {
  assert.deepEqual(openRequestOf('#/reminders-kanban?task=t_12ab&n=k1'), { taskId: 't_12ab', occurrenceId: null, nonce: 'hash:k1' })
  assert.equal(openRequestOf('#/reminders-kanban'), null)
  assert.equal(openRequestOf('#/reminders-kanban?task=../x'), null)
})

// Ticket 35: repeating reminders' occurrences share the feed, and open at their exact occurrence.
const occTask = (id, key, required, token, link = 'l_series') => ({
  ...task(id, required, token),
  occurrence_id: key,
  guard: { status: 'active' },
  destination: destination(link)
})

test('an occurrence question carries its occurrence to the notification, the menu and the activate path', () => {
  const read = feed([{ ...event(7, 't7', 'question', 'K7:70', { reason: 'Blue or green?' }), occurrence_id: 'K7' }], [occTask('t7', 'K7', 'reply', 'K7:70')])
  const note = notificationFor(read.events, read)
  assert.equal(note.taskId, 't7')
  assert.equal(note.occurrenceId, 'K7')
  assert.equal(note.body, 'Blue or green?')
  assert.equal(waitingTasks(read)[0].occurrenceId, 'K7')
  assert.deepEqual(openRequestOf('#/reminders-kanban?task=t7&occurrence=K7-uuid&n=z'), { taskId: 't7', occurrenceId: 'K7-uuid', nonce: 'hash:z' })
  assert.equal(openRequestOf('#/reminders-kanban?task=t7&occurrence=../x').occurrenceId, null)
  assert.equal(openRequestOf('#/reminders-kanban?task=t7').occurrenceId, null)
})

test('an occurrence opens the card showing that exact occurrence, never another card on the same link', () => {
  const dest = card => (card.link ? { owner: 'own1', link: card.link } : null)
  const done = { id: 'copy', link: 'l_series', source: { id: 'copy' }, occurrence: { role: 'history', key: 'K1' } }
  const current = { id: 'rem', link: 'l_series', source: { id: 'rem' }, occurrence: { role: 'delegated', key: 'K2' } }
  const cards = [done, current]
  const occ = { status: 'ok', tasks: [{ key: 'K1', task_id: 't1' }, { key: 'K2', task_id: 't2' }, { key: 'K9', task_id: 't9' }] }
  assert.deepEqual(openTarget(occTask('t2', 'K2', 'reply', 'K2:5'), 'K2', cards, dest, occ), { card: current, occurrence: 'K2' })
  // The board doesn't show that occurrence (yet): the task's own dialog at that occurrence.
  assert.deepEqual(openTarget(occTask('t9', 'K9', 'reply', 'K9:1'), 'K9', cards, dest, occ), { card: null, occurrence: 'K9' })
  // A one-off task still matches its own card by reminder id or link, never a repeating card.
  const oneOff = { ...task('t3', 'reply', 'x:1'), guard: { source_id: 'plain' }, occurrence_id: 'R3' }
  const plain = { id: 'plain', source: { id: 'plain' } }
  assert.deepEqual(openTarget(oneOff, 'R3', [...cards, plain], dest, occ), { card: plain, occurrence: 'R3' })
})

test('a notification for the current occurrence never opens an earlier one when the occurrences read failed or is stale', () => {
  const dest = card => (card.link ? { owner: 'own1', link: card.link } : null)
  const question = occTask('t_cur', 'K_current', 'reply', 'K_current:7')
  // Read failed: no card carries its occurrence, and every card of the reminder shares the link.
  const failedCards = [
    { id: 'copy', link: 'l_series', source: { id: 'copy' } },
    { id: 'rem', link: 'l_series', source: { id: 'rem' } }
  ]
  assert.deepEqual(openTarget(question, 'K_current', failedCards, dest, undefined), { card: null, occurrence: 'K_current' })
  // Stale read: it knows only the earlier occurrence, whose Done copy is on the board.
  const stale = { status: 'ok', tasks: [{ key: 'K_old', task_id: 't_old' }] }
  const staleCards = [
    { id: 'copy', link: 'l_series', source: { id: 'copy' }, occurrence: { role: 'history', key: 'K_old' } },
    { id: 'rem', link: 'l_series', source: { id: 'rem' }, occurrence: { role: 'successor', key: 'K_old' } }
  ]
  assert.deepEqual(openTarget(question, 'K_current', staleCards, dest, stale), { card: null, occurrence: 'K_current' })
  // The activate path after a reload carries no occurrence: the event's own key is used.
  assert.deepEqual(openTarget(question, null, staleCards, dest, stale), { card: null, occurrence: 'K_current' })
})

test('a repeating card shows only its own occurrence’s task; one-off cards match as before', () => {
  const tasks = [occTask('t_old', 'K1', null, null), occTask('t_new', 'K2', 'reply', 'K2:5')]
  const dest = { owner: 'own1', link: 'l_series' }
  const shown = card => tasks.filter(task => showsTask({ card, dest }, task)).map(task => task.task_id)
  assert.deepEqual(shown({ source: { id: 'rem' }, occurrence: { key: 'K2' } }), ['t_new'])
  assert.deepEqual(shown({ source: { id: 'rem' }, occurrence: { key: 'K3' } }), [])
  // A one-off card shows every task of its reminder (after Run again: the stopped one and the new one).
  assert.deepEqual(shown({ source: { id: 'rem' } }), ['t_old', 't_new'])
})

test('a task is an occurrence only when GET /occurrences has its key and task', () => {
  const occ = { status: 'ok', tasks: [{ key: 'K2', task_id: 't2' }] }
  assert.equal(isOccurrenceTask(occ, 't2', 'K2'), true)
  assert.equal(isOccurrenceTask(occ, 't2', 'one-off-row'), false)
  assert.equal(isOccurrenceTask(occ, 't3', 'K2'), false)
  assert.equal(isOccurrenceTask(undefined, 't2', 'K2'), false)
  assert.equal(isOccurrenceTask(occ, 't2', null), false)
})

test('recovering tasks are listed by the names their card and pill use, funding and sign-in included', () => {
  const recovering = (id, required, recovery) => ({ ...task(id, required, null), state: 'failed', guard: { status: 'active' }, recovery })
  const read = feed([], [
    recovering('t1', 'fund_account', { cause: 'balance', action: 'fund_account', column: 'Needs you' }),
    recovering('t2', 'repair_access', { cause: 'access', action: 'repair_access', column: 'Needs you' }),
    recovering('t3', 'retry', { cause: 'ordinary', action: 'retry', column: 'Needs you' }),
    recovering('t4', 'reconcile', { cause: 'ordinary', action: 'reconcile', column: 'Needs you' })
  ], 0, 4)
  const waiting = waitingTasks(read)
  assert.deepEqual(waiting.map(w => [w.taskId, w.short]), [['t1', 'Balance empty'], ['t2', 'Sign-in needs repair'], ['t3', 'Needs a retry'], ['t4', 'Needs a check']])
  assert.equal(waiting.every(w => w.label === w.short), true)
})

test('a usage wait needs nothing from you: never in the need-you menu, as /attention leaves it out of the count', () => {
  const wait = { ...task('t5', null, null), state: 'ready', waiting: true, guard: { status: 'active' }, recovery: { cause: 'capacity', action: 'wait', column: 'In progress', next_check_at: '2026-11-06T16:05:00+00:00' } }
  assert.deepEqual(waitingTasks(feed([], [wait], 0, 0)), [])
  // Even a row that still carries the wait without the waiting flag stays out.
  assert.deepEqual(waitingTasks(feed([], [{ ...wait, waiting: false }], 0, 0)), [])
  // Alongside counted tasks the menu lists exactly the counted ones.
  const retry = { ...task('t6', 'retry', null), state: 'failed', guard: { status: 'active' }, recovery: { cause: 'ordinary', action: 'retry', column: 'Needs you' } }
  const read = feed([], [wait, retry], 0, 1)
  assert.equal(waitingTasks(read).length, needsYouCount(read))
})

test('a menu click opens that exact task for every recovery kind: its card, else the task, never nothing', () => {
  const url = link => `https://mac.example/reminders?owner=own1&link=${link}&profile=default`
  const recovering = (id, required, recovery, extra = {}) => ({
    ...task(id, required, null),
    destination: { owner_id: 'own1', link_id: `l_${id}`, url: url(`l_${id}`) },
    state: 'failed',
    guard: { status: 'active', source_id: `r_${id}` },
    recovery,
    ...extra
  })
  const kinds = [
    recovering('t1', 'retry', { cause: 'ordinary', action: 'retry', column: 'Needs you' }),
    recovering('t2', 'fund_account', { cause: 'balance', action: 'fund_account', column: 'Needs you' }, { state: 'ready' }),
    recovering('t3', 'repair_access', { cause: 'access', action: 'repair_access', column: 'Needs you' }),
    recovering('t4', 'reconcile', { cause: 'ordinary', action: 'reconcile', column: 'Needs you' })
  ]
  const cards = kinds.map(k => ({ id: `card-${k.task_id}`, source: { id: k.guard.source_id, notes: `Do it\n\nOpen in Hermes: ${k.destination.url}` } }))
  const read = feed([], kinds, 0, 4)
  const listed = waitingTasks(read)
  assert.equal(listed.length, 4)
  const dest = entry => taskLinkOf(entry.source)
  const open = (item, onBoard) => {
    const { card } = openTarget(item, null, onBoard, dest, undefined)
    return { kind: openKind(item, card, Boolean(card && dest(card))), card: card?.id ?? null }
  }
  for (const entry of listed) {
    assert.deepEqual(open(read.tasks.find(t => t.task_id === entry.taskId), cards), { kind: 'card', card: `card-${entry.taskId}` }, entry.short)
  }
  // No card on the board (filtered or hidden): the task itself through its stable link.
  assert.deepEqual(open(kinds[1], []), { kind: 'task', card: null })
  // A card that hasn't reread its link yet: the task now (and the opener rereads the board).
  assert.deepEqual(open(kinds[2], [{ id: 'card-t3', source: { id: 'r_t3', notes: '' } }]), { kind: 'task', card: 'card-t3' })
  // No destination but the card is on the board (matched by reminder): its card, not nothing.
  assert.deepEqual(open({ ...kinds[3], destination: null }, cards), { kind: 'card', card: 'card-t4' })
  // Neither yet: pending, so the opener rereads and tries again.
  assert.deepEqual(open({ ...kinds[0], destination: null }, []), { kind: 'pending', card: null })
  assert.deepEqual(open(undefined, cards), { kind: 'pending', card: null })
})

test('the Needs you key changes exactly when delegated work enters or leaves Needs you', async () => {
  const { needsYouKey } = await import('../src/lib/attention.js')
  const card = (id, column, agent = true) => ({ id, column, agent: agent ? { status: 'x' } : null })
  assert.equal(needsYouKey(undefined), '')
  assert.equal(needsYouKey([card('a', 'In progress'), card('b', 'Needs you', false)]), '')
  // Order on the board doesn't matter; membership does.
  assert.equal(needsYouKey([card('b', 'Needs you'), card('a', 'Needs you')]), needsYouKey([card('a', 'Needs you'), card('b', 'Needs you')]))
  assert.notEqual(needsYouKey([card('a', 'Needs you')]), needsYouKey([card('a', 'In progress')]))
})

test('a result for the task on screen never pops a toast, even right after Run again', async () => {
  const { showsTask } = await import('../src/lib/attention.js')
  const card = { id: 'c', source: { id: 'rem-1', notes: '' } }
  const dest = { owner: 'o', link: 'L1' }
  const visible = { card, dest }
  // Run again keeps the stopped task in the feed beside the new one, under the same reminder and link.
  const stopped = { task_id: 't_old', guard: { source_id: 'rem-1' }, destination: { link_id: 'L1', owner_id: 'o' } }
  const rerun = { task_id: 't_new', guard: { source_id: 'rem-1' }, destination: { link_id: 'L1', owner_id: 'o' } }
  assert.equal(showsTask(visible, rerun), true)
  assert.equal(showsTask(visible, stopped), true)
  // Matched by link alone when the guard hasn't named the reminder yet.
  assert.equal(showsTask(visible, { task_id: 't_new', destination: { link_id: 'L1', owner_id: 'o' } }), true)
  // Another reminder's task still notifies.
  assert.equal(showsTask(visible, { task_id: 't_x', guard: { source_id: 'rem-2' }, destination: { link_id: 'L2', owner_id: 'o' } }), false)
  // A repeating reminder's card shows one occurrence only.
  const occurrenceCard = { card: { id: 'r', source: { id: 'rem-3' }, occurrence: { key: 'occ-2' } }, dest: { owner: 'o', link: 'L3' } }
  assert.equal(showsTask(occurrenceCard, { task_id: 't2', occurrence_id: 'occ-2' }), true)
  assert.equal(showsTask(occurrenceCard, { task_id: 't1', occurrence_id: 'occ-1', destination: { link_id: 'L3', owner_id: 'o' } }), false)
  // A task's own dialog (not on the board) matches by task id; nothing open matches nothing.
  assert.equal(showsTask({ taskId: 't9' }, { task_id: 't9' }), true)
  assert.equal(showsTask(null, rerun), false)
})

test('a toast held while a dialog was open shows afterwards only if its task still needs you', async () => {
  const { stillNeedsYou } = await import('../src/lib/attention.js')
  const feed = { tasks: [{ task_id: 'a', required_action: 'review' }, { task_id: 'b', required_action: null }] }
  assert.equal(stillNeedsYou({ taskId: 'a', count: 1 }, feed), true)
  // Answered or accepted in the meantime (from another device, say): nothing to show.
  assert.equal(stillNeedsYou({ taskId: 'b', count: 1 }, feed), false)
  assert.equal(stillNeedsYou({ taskId: 'gone', count: 1 }, feed), false)
  assert.equal(stillNeedsYou({ taskId: 'a', count: 2 }, feed), true)
  assert.equal(stillNeedsYou(null, feed), false)
  // One about a held result waits for that result only (Sol round 4, T19).
  const held = { taskId: 'a', count: 1, held: 'oa:5' }
  const holding = { task_id: 'a', required_action: 'retry', accept_refused: { kind: 'retry' }, attention: { token: 'oa:5' } }
  assert.equal(stillNeedsYou(held, { tasks: [holding] }), true)
  assert.equal(stillNeedsYou(held, { tasks: [{ ...holding, accept_refused: null, attention: null }] }), false)
  assert.equal(stillNeedsYou(held, { tasks: [{ ...holding, attention: { token: 'oa:9' } }] }), false)
})

test('a toast is dropped for the task on screen, held over any other dialog, shown otherwise', async () => {
  const { toastFate } = await import('../src/lib/attention.js')
  const visible = { card: { id: 'c', source: { id: 'rem-1' } }, dest: { owner: 'o', link: 'L1' } }
  const mine = { task_id: 't_new', guard: { source_id: 'rem-1' } }
  const other = { task_id: 't_b', guard: { source_id: 'rem-2' } }
  // Shot 09 of after-80-81: the result toast was up when that task's dialog opened over it.
  assert.equal(toastFate({ taskId: 't_new', count: 1 }, visible, mine, true), 'drop')
  assert.equal(toastFate({ taskId: 't_b', count: 1 }, visible, other, true), 'hold')
  // An editor or any other dialog (no task on screen) holds it too; no dialog shows it.
  assert.equal(toastFate({ taskId: 't_b', count: 1 }, null, other, true), 'hold')
  assert.equal(toastFate({ taskId: 't_b', count: 1 }, null, other, false), 'show')
  // "2 tasks need you" names more than the open one: held, not dropped.
  assert.equal(toastFate({ taskId: 't_new', count: 2 }, visible, mine, true), 'hold')
})

test('several dialogs can report what they show; any match counts', async () => {
  const { showsTask } = await import('../src/lib/attention.js')
  const targets = [{ taskId: 't_changed' }, { card: { id: 'c', source: { id: 'rem-1' } }, dest: null }]
  assert.equal(showsTask(targets, { task_id: 't_changed' }), true)
  assert.equal(showsTask(targets, { task_id: 't_x', guard: { source_id: 'rem-1' } }), true)
  assert.equal(showsTask(targets, { task_id: 't_y', guard: { source_id: 'rem-9' } }), false)
  assert.equal(showsTask([], { task_id: 't_y' }), false)
})

test('a task with no written link ("Only on this Mac") opens from its stored binding', async () => {
  const { cardDest } = await import('../src/lib/task-link.js')
  const local = { task_id: 't9', guard: { source_id: 'r9' }, destination: { owner_id: 'own1', link_id: 'l_t9', url: null } }
  const dest = entry => cardDest(entry, 'default')
  const open = (item, onBoard) => {
    const { card } = openTarget(item, null, onBoard, dest, undefined)
    return { kind: openKind(item, card, Boolean(card && dest(card))), card: card?.id ?? null }
  }
  // Its card carries the row's binding, not a link in the notes: the card's dialog.
  const card = { id: 'card-t9', source: { id: 'r9', notes: 'Do it' }, agent: { row: { task_id: 't9', destination: local.destination } } }
  assert.deepEqual(open(local, [card]), { kind: 'card', card: 'card-t9' })
  // Not on the board: the task's own dialog through the binding, though it has no URL.
  assert.deepEqual(open(local, []), { kind: 'task', card: null })
  // A binding that doesn't name a task is no binding.
  assert.deepEqual(open({ ...local, destination: { url: null } }, []), { kind: 'pending', card: null })
})

test('waiting groups: one section per need, in first-seen order, rows kept in order', () => {
  const read = feed([], [task('a', 'reply', 'o:1'), task('b', 'retry', 'o:2'), task('c', 'reply', 'o:3'), task('d', 'retry', 'o:4'), task('e', 'review', 'o:5')], 0, 5)
  assert.deepEqual(
    waitingGroups(waitingTasks(read)).map(g => [g.label, g.tasks.map(t => t.taskId)]),
    [['Answer Hermes', ['a', 'c']], ['Failed', ['b', 'd']], ['Review result', ['e']]]
  )
  assert.deepEqual(waitingGroups([]), [])
})

test('a menu dot is its board card\'s dot whenever the card is on the board', () => {
  // The feed says needs_reconciliation (danger) while the card keeps its verified pause (attention).
  const paused = { ...task('p', 'reconcile', null), state: 'needs_reconciliation', guard: { status: 'active', source_id: 'r_p' } }
  const loose = { ...task('q', 'reconcile', null), state: 'needs_reconciliation', guard: { status: 'active', source_id: 'r_q' } }
  const read = feed([], [paused, loose], 0, 2)
  // dest: the task link the card's reminder carries.
  const cards = [{ id: 'card-p', source: { id: 'r_p' }, dest: { owner: 'own1', link: 'l_p' }, agent: { tone: 'attention' } }]
  const dest = card => card.dest ?? null
  const listed = waitingTasks(read)
  assert.deepEqual(listed.map(w => w.tone), ['danger', 'danger'])
  // Card on the board: its dot. No card (filtered out): the feed's own state.
  assert.deepEqual(withCardTones(listed, read, cards, dest, null).map(w => [w.taskId, w.tone]), [['p', 'attention'], ['q', 'danger']])
  // A card the click wouldn't open (no link yet while the task has its own binding): the task's dot.
  const stale = [{ id: 'card-p', source: { id: 'r_p' }, agent: { tone: 'running' } }]
  assert.deepEqual(withCardTones(listed, read, stale, dest, null).map(w => w.tone), ['danger', 'danger'])
  // No board on screen: unchanged.
  assert.equal(withCardTones(listed, read, null, dest, null), listed)
})

test('every menu dot is the dot its card shows on the board', () => {
  const recovering = (id, action) => ({ ...task(id, action, null), state: 'failed', guard: { status: 'active' }, recovery: { cause: 'ordinary', action, column: 'Needs you' } })
  const tasks = [
    { ...task('a', 'reply', 'o:1'), state: 'question' },
    { ...task('b', 'review', 'o:2'), state: 'result' },
    recovering('c', 'retry'),
    recovering('d', 'reconcile'),
    recovering('e', 'fund_account'),
    // A pause that needs reconciling stays Paused on its card, so its dot stays attention.
    { ...task('f', 'reconcile', null), state: 'paused', guard: { status: 'paused', reason: 'resume_uncertain', reconciliation: 'required' } },
    // Accept refused for good: the card asks for a retry.
    { ...task('g', 'retry', 'o:7'), state: 'result', accept_refused: { kind: 'stale' } }
  ]
  const listed = waitingTasks(feed([], tasks, 0, tasks.length))
  assert.equal(listed.length, tasks.length)
  for (const entry of listed) {
    const live = tasks.find(t => t.task_id === entry.taskId)
    assert.equal(entry.tone, agentState({ ...live, status: live.state }, null, live).tone, entry.taskId)
  }
  assert.deepEqual(
    Object.fromEntries(listed.map(w => [w.taskId, w.tone])),
    { a: 'attention', b: 'attention', c: 'danger', d: 'attention', e: 'attention', f: 'attention', g: 'danger' }
  )
})

test('a pause is listed by what changed, as its card names it, not under one Paused heading', () => {
  const pausedBy = (id, required, reason) => ({ ...task(id, required, null), state: 'paused', guard: { status: 'paused', reason } })
  const occurrence = { ...task('t4', 'resume', null), state: 'paused', guard: { status: 'paused' }, occurrence_id: 'K1' }
  const read = feed([], [pausedBy('t1', 'resume', 'instructions_changed'), pausedBy('t2', 'reconcile', 'resume_uncertain'), pausedBy('t3', 'reconcile', 'source_ineligible'), occurrence], 0, 4)
  const listed = waitingTasks(read)
  const card = id => agentState({ ...read.tasks.find(t => t.task_id === id), status: 'paused' }).label
  assert.deepEqual(listed.map(w => [w.taskId, w.short]), [['t1', 'Instructions changed'], ['t2', 'Check before resuming'], ['t3', 'Changed in Reminders'], ['t4', 'Paused']])
  for (const entry of listed) assert.equal(entry.short, card(entry.taskId), entry.taskId)
  assert.deepEqual(waitingGroups(listed).map(group => group.label), ['Instructions changed', 'Check before resuming', 'Changed in Reminders', 'Paused'])
})

test('an open request for a task that was run again lands on the run that replaced it', () => {
  const dest = card => (card.link ? { owner: 'own1', link: card.link } : null)
  // A repeating reminder: Run again made a new occurrence row (K2) beside the stopped one (K1).
  const old = { ...occTask('t1', 'K1', null, null), replaced_by: 't2' }
  const again = { ...occTask('t2', 'K2', null, null), replaced_by: null }
  const tasks = [old, again]
  assert.deepEqual(latestRun(tasks, 't1', 'K1'), { task: again, occurrenceId: 'K2' })
  const occ = { status: 'ok', tasks: [{ key: 'K1', task_id: 't1' }, { key: 'K2', task_id: 't2' }] }
  const current = { id: 'rem', link: 'l_series', source: { id: 'rem' }, occurrence: { role: 'delegated', key: 'K2' } }
  const { task: target, occurrenceId } = latestRun(tasks, 't1', 'K1')
  assert.deepEqual(openTarget(target, occurrenceId, [current], dest, occ), { card: current, occurrence: 'K2' })
  // Not run again, or the replacement isn't in this read yet: the task asked for, at its occurrence.
  assert.deepEqual(latestRun(tasks, 't2', 'K2'), { task: again, occurrenceId: 'K2' })
  assert.deepEqual(latestRun([old], 't1', 'K1'), { task: old, occurrenceId: 'K1' })
  assert.deepEqual(latestRun(tasks, 't9', null), { task: undefined, occurrenceId: null })
  // A one-off: its card is found by reminder id, and the new run's own dialog opens off the board.
  const stopped = { ...task('t3', null, null), guard: { source_id: 'plain' }, occurrence_id: 'R3', replaced_by: 't4' }
  const rerun = { ...task('t4', null, null), guard: { source_id: 'plain' }, occurrence_id: 'R4', replaced_by: null }
  assert.deepEqual(latestRun([stopped, rerun], 't3', null), { task: rerun, occurrenceId: 'R4' })
  assert.equal(openKind(rerun, null, false), 'task')
})

test("Run again's own answer names the new run: a feed read from before it opens that run, never the stopped one", () => {
  const record = new Map([['t3', { taskId: 't4', occurrenceId: 'R4' }]])
  const ranAgain = id => record.get(id) ?? null
  // The feed was read before Run again: it neither lists t4 nor says t3 was replaced.
  const stopped = { ...task('t3', 'reply', 'tok3'), guard: { source_id: 'plain' }, occurrence_id: 'R3', replaced_by: null }
  const { task: target, occurrenceId } = latestRun([stopped], 't3', 'R3', ranAgain)
  assert.equal(target.task_id, 't4')
  assert.equal(occurrenceId, 'R4')
  // It stands in with the stopped run's reminder and task link, and nothing the stopped run waited on.
  assert.deepEqual(target.destination, stopped.destination)
  assert.equal(sourceIdOf(target), 'plain')
  assert.equal(target.attention, null)
  assert.equal(target.required_action, null)
  assert.equal(openKind(target, null, false), 'task')
  // Once a read lists the new run, its own entry.
  const rerun = { ...task('t4', null, null), guard: { source_id: 'plain' }, occurrence_id: 'R4', replaced_by: null }
  assert.deepEqual(latestRun([stopped, rerun], 't3', 'R3', ranAgain), { task: rerun, occurrenceId: 'R4' })
  // The feed and the answers chain to the newest run, and a loop never hangs.
  const first = { ...task('t1', null, null), occurrence_id: 'R1', replaced_by: 't3' }
  assert.equal(latestRun([first, stopped], 't1', 'R1', ranAgain).task.task_id, 't4')
  const loop = id => ({ t3: { taskId: 't4', occurrenceId: 'R4' }, t4: { taskId: 't3', occurrenceId: 'R3' } })[id] ?? null
  assert.equal(latestRun([stopped, rerun], 't3', 'R3', loop).task.task_id, 't4')
  // No answer recorded: the task asked for.
  assert.deepEqual(latestRun([stopped], 't3', 'R3'), { task: stopped, occurrenceId: 'R3' })
})

test("a one-off's new run is the row in its reminder's slot of the Run again answer", () => {
  const rows = [
    { key: 'R3', storage_key: 'R3', task_id: 't3', expected: { id: 'plain' } },
    { key: 'R4', task_id: 't4', expected: { id: 'plain' } },
    { key: 'X1', task_id: 't9', expected: { id: 'other' } }
  ]
  assert.deepEqual(slotRun(rows, 'plain'), { taskId: 't4', occurrenceId: 'R4' })
  assert.equal(slotRun(rows, 'missing'), null)
  assert.equal(slotRun([{ key: 'R5', task_id: null, expected: { id: 'plain' } }], 'plain'), null, 'no task yet')
  assert.equal(slotRun(undefined, 'plain'), null)
})

test('awaitsNewerRun: only a run Run again could replace, shown exactly, with no newer run known, waits for the read after the click', () => {
  const stopped = { task_id: 't1', state: 'stopped' }
  assert.equal(awaitsNewerRun(stopped, 't1', 'task', null, false), true, 'Run again elsewhere may have replaced it')
  assert.equal(awaitsNewerRun(stopped, 't1', 'task', null, true), false, 'the read after the click is in')
  assert.equal(awaitsNewerRun(stopped, 't1', 'card', { id: 'c1' }, false), false, "a one-off's card shows its newest run")
  assert.equal(awaitsNewerRun(stopped, 't1', 'card', { id: 'c1', occurrence: { key: 'K1' } }, false), true, "an occurrence's card shows that exact run")
  assert.equal(awaitsNewerRun({ ...stopped, task_id: 't2' }, 't1', 'task', null, false), false, 'the newer run is known: it opens at once')
  assert.equal(awaitsNewerRun({ task_id: 't1', state: 'paused' }, 't1', 'task', null, false), true, 'a paused occurrence can be run again too')
  assert.equal(awaitsNewerRun({ task_id: 't1', state: 'question' }, 't1', 'task', null, false), false, 'a run Run again never replaces opens at once')
})

test('readFailure: a dialog waiting on the read after the click says when that read failed, and only that read (#230)', () => {
  const click = 1000
  assert.equal(readFailure({ at: 900, ok: true }, click), null, 'nothing read since the click yet: loading')
  assert.equal(readFailure({ at: 900, ok: true, failedAt: 1100, problem: 'unavailable' }, click), 'unavailable', 'the read sent after the click failed')
  assert.equal(readFailure({ at: 900, ok: true, failedAt: 1100, problem: 'sign_in' }, click), 'sign_in', 'with its own kind')
  assert.equal(readFailure({ at: 900, ok: true, failedAt: 1100 }, click), 'unavailable')
  assert.equal(readFailure({ at: 900, ok: true, failedAt: 950, problem: 'unavailable' }, click), null, 'a read from before the click says nothing about it')
  assert.equal(readFailure({ at: 1200, ok: true, failedAt: 1100, problem: 'unavailable' }, click), null, 'a good read since recovers it')
  assert.equal(readFailure({ at: 1100, ok: false }, click), 'unavailable', 'answered without tasks')
  // Try again moves `since` to its own time: the failure before it shows nothing until the next read.
  assert.equal(readFailure({ at: 900, ok: true, failedAt: 1100, problem: 'unavailable' }, 1150), null)
  assert.equal(readFailure({ at: 900, ok: true, failedAt: 1300, problem: 'unavailable' }, 1150), 'unavailable')
})
