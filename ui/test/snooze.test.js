import assert from 'node:assert/strict'
import { test } from 'node:test'

// Presets are local wall-clock times: pin the zone so the fixed clocks below mean what they say.
process.env.TZ = 'America/New_York'

const {
  attentionLabel,
  cardTaskId,
  countdown,
  customStart,
  customUntil,
  inTurn,
  localInput,
  nextWake,
  settlePending,
  snoozePresets,
  snoozeRefusal,
  snoozeState,
  snoozeTarget,
  splitSnoozed,
  wakeLabel
} = await import('../src/lib/snooze.js')

const local = (y, m, d, h, min = 0, sec = 0) => new Date(y, m - 1, d, h, min, sec)
const menu = now => snoozePresets(now).map(preset => [preset.label, preset.until && preset.until.toString().slice(0, 21)])

test('a weekday morning offers every preset, soonest first, each with its own wake time', () => {
  const wednesday = local(2026, 12, 2, 10)
  assert.deepEqual(menu(wednesday), [
    ['In 1 hour', 'Wed Dec 02 2026 11:00'],
    ['In 3 hours', 'Wed Dec 02 2026 13:00'],
    ['This evening', 'Wed Dec 02 2026 18:00'],
    ['Tomorrow', 'Thu Dec 03 2026 09:00'],
    ['Next week', 'Mon Dec 07 2026 09:00'],
    ['Indefinitely', null]
  ])
})

test('presets within a minute of each other collapse to the earlier label', () => {
  // At 3 PM, in 3 hours is 6 PM: This evening says nothing new.
  assert.deepEqual(
    menu(local(2026, 12, 2, 15)).map(([label]) => label),
    ['In 1 hour', 'In 3 hours', 'Tomorrow', 'Next week', 'Indefinitely']
  )
  assert.deepEqual(
    menu(local(2026, 12, 2, 14, 59, 30)).map(([label]) => label),
    ['In 1 hour', 'In 3 hours', 'Tomorrow', 'Next week', 'Indefinitely']
  )
})

test('an evening after 6 PM hides This evening, which has passed', () => {
  assert.deepEqual(menu(local(2026, 12, 2, 19, 30)), [
    ['In 1 hour', 'Wed Dec 02 2026 20:30'],
    ['In 3 hours', 'Wed Dec 02 2026 22:30'],
    ['Tomorrow', 'Thu Dec 03 2026 09:00'],
    ['Next week', 'Mon Dec 07 2026 09:00'],
    ['Indefinitely', null]
  ])
  assert.ok(!menu(local(2026, 12, 2, 18)).some(([label]) => label === 'This evening'))
})

test('on a Sunday, next week is tomorrow and shows once, as Tomorrow', () => {
  assert.deepEqual(menu(local(2026, 12, 6, 10)), [
    ['In 1 hour', 'Sun Dec 06 2026 11:00'],
    ['In 3 hours', 'Sun Dec 06 2026 13:00'],
    ['This evening', 'Sun Dec 06 2026 18:00'],
    ['Tomorrow', 'Mon Dec 07 2026 09:00'],
    ['Indefinitely', null]
  ])
})

test('on a Monday, next week is the Monday after', () => {
  const next = snoozePresets(local(2026, 12, 7, 8)).find(preset => preset.id === 'next-week')
  assert.equal(next.until.toString().slice(0, 21), 'Mon Dec 14 2026 09:00')
})

test('just before midnight, tomorrow is the next morning and the hours cross into it', () => {
  assert.deepEqual(menu(local(2026, 12, 2, 23, 59)), [
    ['In 1 hour', 'Thu Dec 03 2026 00:59'],
    ['In 3 hours', 'Thu Dec 03 2026 02:59'],
    ['Tomorrow', 'Thu Dec 03 2026 09:00'],
    ['Next week', 'Mon Dec 07 2026 09:00'],
    ['Indefinitely', null]
  ])
  // A Saturday just before midnight: Tomorrow is Sunday, Next week the Monday after.
  assert.deepEqual(
    menu(local(2026, 12, 5, 23, 59)).slice(2, 4),
    [
      ['Tomorrow', 'Sun Dec 06 2026 09:00'],
      ['Next week', 'Mon Dec 07 2026 09:00']
    ]
  )
})

test('the preset list depends only on the time it is given', () => {
  const now = local(2026, 12, 2, 10)
  assert.deepEqual(snoozePresets(now), snoozePresets(new Date(now)))
})

test('the countdown reads 45m, 3h, 2d or ∞, and never 0m', () => {
  const now = local(2026, 12, 2, 10)
  assert.equal(countdown(new Date(+now + 45 * 60_000), now), '45m')
  assert.equal(countdown(new Date(+now + 3 * 3_600_000), now), '3h')
  assert.equal(countdown(new Date(+now + 2 * 86_400_000).toISOString(), now), '2d')
  assert.equal(countdown(null, now), '∞')
  assert.equal(countdown(new Date(+now + 10_000), now), '1m')
  assert.equal(countdown(new Date(+now - 60_000), now), '1m')
})

test('a wake time reads as a time today, a weekday this week, else a date', () => {
  const now = local(2026, 12, 2, 10)
  assert.equal(wakeLabel(local(2026, 12, 2, 18), now, 'en-US'), '6:00 PM')
  assert.equal(wakeLabel(local(2026, 12, 3, 9), now, 'en-US'), 'Thu 9:00 AM')
  assert.equal(wakeLabel(local(2026, 12, 7, 9).toISOString(), now, 'en-US'), 'Mon 9:00 AM')
  assert.equal(wakeLabel(local(2026, 12, 9, 9), now, 'en-US'), 'Dec 9 9:00 AM')
})

const NOW = new Date('2026-12-02T15:00:00Z')
const LATER = '2026-12-02T18:00:00Z'
const task = (id, extra = {}) => ({ task_id: id, required_action: 'reply', attention_token: `k${id}:1`, snooze: null, ...extra })
const feedOf = (tasks, needs) => ({ status: 'ok', cursor: 1, tasks, needs_you_count: needs, snoozed_count: tasks.filter(t => t.snooze).length })

test('a snoozed task leaves the count the feed already lowered', () => {
  const feed = feedOf([task('a', { snooze: { until: LATER } }), task('b'), task('c', { snooze: { until: null } })], 1)
  const state = snoozeState(feed, null, NOW)
  assert.deepEqual([...state.byTask], [
    ['a', { until: LATER, token: 'ka:1' }],
    ['c', { until: null, token: 'kc:1' }]
  ])
  assert.deepEqual([state.needsYou, state.snoozed], [1, 2])
})

test("this client's own snooze and wake count before the next read agrees", () => {
  const feed = feedOf([task('a', { snooze: { until: LATER } }), task('b')], 1)
  const pending = new Map([
    ['a', { token: 'ka:1', snooze: null, at: +NOW }],
    ['b', { token: 'kb:1', snooze: { until: null }, at: +NOW }]
  ])
  const state = snoozeState(feed, pending, NOW)
  assert.deepEqual([...state.byTask.keys()], ['b'])
  assert.deepEqual([state.needsYou, state.snoozed], [1, 1])
})

test('a pending snooze made for an older token no longer applies', () => {
  const feed = feedOf([task('a', { attention_token: 'ka:2' })], 1)
  const pending = new Map([['a', { token: 'ka:1', snooze: { until: LATER }, at: +NOW }]])
  const state = snoozeState(feed, pending, NOW)
  assert.equal(state.byTask.size, 0)
  assert.equal(state.needsYou, 1)
})

test('a snooze whose time passed here is back in Needs you, and Woke once a read says so', () => {
  const feed = feedOf([task('a', { snooze: { until: LATER, woke: false } })], 0)
  const state = snoozeState(feed, null, new Date(LATER))
  assert.deepEqual([state.byTask.size, state.needsYou, state.snoozed], [0, 1, 0])
  assert.equal(state.woke.size, 0)
  const read = feedOf([task('a', { snooze: { until: LATER, woke: true } })], 1)
  assert.deepEqual([...snoozeState(read, null, new Date(LATER)).woke], ['a'])
})

test('a woke task counts in Needs you and carries its mark until it is opened', () => {
  const feed = feedOf([task('a', { snooze: { until: LATER, woke: true } }), task('b', { snooze: { until: null, woke: false } })], 1)
  const state = snoozeState(feed, null, NOW)
  assert.deepEqual([...state.woke], ['a'])
  assert.deepEqual([...state.byTask.keys()], ['b'])
  assert.deepEqual([state.needsYou, state.snoozed], [1, 1])
  // Opening it here: the mark goes at once, the count stays.
  const opened = snoozeState(feed, new Map([['a', { token: 'ka:1', snooze: null, opened: true, at: +NOW }]]), NOW)
  assert.deepEqual([opened.woke.size, opened.needsYou], [0, 1])
  // Snoozing it again here: it leaves the count before the read agrees.
  const again = snoozeState(feed, new Map([['a', { token: 'ka:1', snooze: { until: null }, at: +NOW }]]), NOW)
  assert.deepEqual([again.woke.size, again.needsYou, again.snoozed], [0, 0, 2])
  // A task that no longer needs you has no mark, whatever the read still carries.
  const done = feedOf([task('a', { required_action: null, attention_token: null, snooze: { until: LATER, woke: true } })], 0)
  assert.equal(snoozeState(done, null, NOW).woke.size, 0)
})

test('an open waits for a read that drops the woke snooze', () => {
  const pending = new Map([['a', { token: 'ka:1', snooze: null, opened: true, at: +NOW }]])
  const stale = feedOf([task('a', { snooze: { until: LATER, woke: true } })], 1)
  assert.equal(settlePending(pending, stale, +NOW + 1000), pending)
  assert.equal(settlePending(pending, feedOf([task('a')], 1), +NOW + 1000).size, 0)
})

test('opening a Woke card here never wakes a snooze another Desktop made of it meanwhile', () => {
  const pending = new Map([['a', { token: 'ka:1', snooze: null, opened: true, at: +NOW }]])
  const resnoozed = feedOf([task('a', { snooze: { until: LATER, woke: false } })], 0)
  const state = snoozeState(resnoozed, pending, NOW)
  assert.deepEqual([...state.byTask], [['a', { until: LATER, token: 'ka:1' }]])
  assert.deepEqual([state.woke.size, state.needsYou, state.snoozed], [0, 0, 1])
  // That read is the open's answer: nothing is left to hold the card in Needs you.
  assert.equal(settlePending(pending, resnoozed, +NOW + 1000).size, 0)
  // A wake made here still holds the card in Needs you until a read agrees.
  const woken = new Map([['a', { token: 'ka:1', snooze: null, at: +NOW }]])
  assert.equal(snoozeState(resnoozed, woken, NOW).byTask.size, 0)
  assert.equal(settlePending(woken, resnoozed, +NOW + 1000), woken)
})

test('Custom… starts on the first whole hour at least half an hour away', () => {
  assert.equal(customStart(local(2026, 12, 2, 10)), '2026-12-02T11:00')
  assert.equal(customStart(local(2026, 12, 2, 10, 20)), '2026-12-02T11:00')
  assert.equal(customStart(local(2026, 12, 2, 10, 30)), '2026-12-02T11:00')
  assert.equal(customStart(local(2026, 12, 2, 10, 40)), '2026-12-02T12:00')
  assert.equal(customStart(local(2026, 12, 31, 23, 45)), '2027-01-01T01:00')
  assert.equal(localInput(local(2026, 3, 4, 7, 5)), '2026-03-04T07:05')
})

test('Custom… takes a local time ahead of now and refuses the past or an empty field', () => {
  const now = local(2026, 12, 2, 10, 15)
  assert.equal(customUntil('2026-12-02T18:30', now).until.toString().slice(0, 21), 'Wed Dec 02 2026 18:30')
  assert.equal(customUntil('2027-01-05T09:00:30', now).until.toString().slice(0, 24), 'Tue Jan 05 2027 09:00:30')
  assert.deepEqual(customUntil('2026-12-02T10:15', now), { error: 'Pick a time in the future.' })
  assert.deepEqual(customUntil('2026-12-01T18:00', now), { error: 'Pick a time in the future.' })
  assert.deepEqual(customUntil('', now), { error: 'Pick a date and time first.' })
  assert.deepEqual(customUntil(undefined, now), { error: 'Pick a date and time first.' })
  assert.deepEqual(customUntil('2026-02-30T09:00', now), { error: 'Pick a date and time first.' })
})

test('in the hour the clock turns back, Custom… means the time still ahead', () => {
  // New York, 2026-11-01: 1:00 to 1:59 happens twice, first in EDT, then in EST.
  const firstPass = new Date('2026-11-01T05:30:00Z')
  assert.equal(customStart(firstPass), '2026-11-01T01:00')
  assert.equal(customUntil('2026-11-01T01:00', firstPass).until.toISOString(), '2026-11-01T06:00:00.000Z')
  // At the first 1:20, the second 1:00 is 40 minutes away. At 0:45 the field's 1:00 would be the
  // first one, 15 minutes away, so it starts at 2:00.
  assert.equal(customStart(new Date('2026-11-01T05:20:00Z')), '2026-11-01T01:00')
  assert.equal(customStart(new Date('2026-11-01T04:45:00Z')), '2026-11-01T02:00')
  assert.equal(customUntil('2026-11-01T01:50', new Date('2026-11-01T05:20:00Z')).until.toISOString(), '2026-11-01T05:50:00.000Z')
  const secondPass = new Date('2026-11-01T06:20:00Z')
  assert.equal(customUntil('2026-11-01T01:50', secondPass).until.toISOString(), '2026-11-01T06:50:00.000Z')
  assert.deepEqual(customUntil('2026-11-01T01:10', secondPass), { error: 'Pick a time in the future.' })
  // Spring forward has no repeated hour: a time it skips still lands after the jump.
  assert.equal(customUntil('2026-03-08T02:30', new Date('2026-03-08T06:50:00Z')).until.toISOString(), '2026-03-08T07:30:00.000Z')
  for (let at = Date.parse('2026-11-01T04:00:00Z'); at < Date.parse('2026-11-01T08:00:00Z'); at += 1000) {
    const now = new Date(at)
    assert.ok(customUntil(customStart(now), now).until - now >= 30 * 60_000, `the suggested time at ${now.toISOString()} is taken, half an hour away or more`)
  }
})

test('where the clock turns back half an hour or two hours, Custom… starts on the first whole hour it can name', () => {
  // Lord Howe Island, 2026-04-05: 2:00 becomes 1:30. Troll, Antarctica, 2026-10-25: 3:00 becomes 1:00.
  const cases = [
    ['Australia/Lord_Howe', '2026-04-04T14:10:00Z', '2026-04-05T02:00'],
    ['Antarctica/Troll', '2026-10-24T23:50:00Z', '2026-10-25T01:00']
  ]
  try {
    for (const [zone, at, expected] of cases) {
      process.env.TZ = zone
      assert.equal(customStart(new Date(at)), expected, zone)
      for (let moment = Date.parse(at) - 2 * 3_600_000; moment < Date.parse(at) + 3 * 3_600_000; moment += 1000) {
        const now = new Date(moment)
        const start = customStart(now)
        assert.ok(start.endsWith(':00') && customUntil(start, now).until - now >= 30 * 60_000, `${zone}: the suggested time at ${now.toISOString()} is ${start}`)
      }
    }
  } finally {
    process.env.TZ = 'America/New_York'
  }
})

test('a task that needs nothing is never snoozed, and no read counts nothing', () => {
  const feed = feedOf([task('a', { required_action: null, attention_token: null, snooze: null })], 0)
  assert.deepEqual(snoozeState(feed, new Map([['a', { token: 'ka:1', snooze: { until: null }, at: 0 }]]), NOW).snoozed, 0)
  assert.deepEqual(snoozeState(null, null, NOW), { byTask: new Map(), woke: new Set(), needsYou: 0, snoozed: 0 })
  assert.deepEqual(snoozeState({ status: 'setup_required' }, null, NOW).needsYou, 0)
})

test('pending snoozes stay until a read agrees, the token moves on, or they grow old', () => {
  const pending = new Map([
    ['a', { token: 'ka:1', snooze: { until: LATER }, at: +NOW }],
    ['b', { token: 'kb:1', snooze: null, at: +NOW }],
    ['c', { token: 'kc:1', snooze: { until: null }, at: +NOW }]
  ])
  const stale = feedOf([task('a'), task('b', { snooze: { until: LATER } }), task('c')], 2)
  assert.equal(settlePending(pending, stale, +NOW + 1000), pending)
  const caughtUp = feedOf([task('a', { snooze: { until: LATER } }), task('b'), task('c', { attention_token: 'kc:2' })], 2)
  assert.equal(settlePending(pending, caughtUp, +NOW + 1000).size, 0)
  assert.equal(settlePending(pending, stale, +NOW + 31_000).size, 0)
  assert.equal(settlePending(null, stale, +NOW), null)
  // The backend keeps whole seconds of the time this client sent.
  const precise = new Map([['a', { token: 'ka:1', snooze: { until: '2026-12-02T18:00:00.250Z' }, at: +NOW }]])
  assert.equal(settlePending(precise, caughtUp, +NOW + 1000).size, 0)
})

test('the next wake is the soonest timed snooze', () => {
  const byTask = new Map([
    ['a', { until: null }],
    ['b', { until: '2026-12-02T15:30:00Z' }],
    ['c', { until: LATER }]
  ])
  assert.equal(nextWake(byTask), Date.parse('2026-12-02T15:30:00Z'))
  assert.equal(nextWake(new Map([['a', { until: null }]])), null)
  assert.equal(nextWake(new Map()), null)
})

test('the header reads the need-you count with the snoozed count beside it', () => {
  assert.equal(attentionLabel(2, 1), '2 need you · 1 snoozed')
  assert.equal(attentionLabel(1, 0), '1 needs you')
  assert.equal(attentionLabel(0, 3), '3 snoozed')
  assert.equal(attentionLabel(0, 0), '')
})

const card = (id, extra = {}) => ({
  id,
  column: 'Needs you',
  owner: 'agent',
  agent: { row: { task_id: id } },
  ...extra
})

test('only a Needs you card whose task waits on you here can be snoozed', () => {
  const feed = feedOf([task('a'), task('b', { required_action: null, attention_token: null }), task('s', { snooze: { until: null } })], 1)
  const { byTask } = snoozeState(feed, null, NOW)
  assert.deepEqual(snoozeTarget(card('a'), feed, byTask), { taskId: 'a', token: 'ka:1' })
  assert.equal(snoozeTarget(card('b'), feed, byTask), null)
  assert.equal(snoozeTarget(card('s'), feed, byTask), null)
  assert.equal(snoozeTarget(card('a', { column: 'In progress' }), feed, byTask), null)
  assert.equal(snoozeTarget(card('a', { owner: 'human' }), feed, byTask), null)
  assert.equal(snoozeTarget(card('a', { elsewhere: { mac: 'Mini' } }), feed, byTask), null)
  assert.equal(snoozeTarget(card('x'), feed, byTask), null)
  assert.equal(snoozeTarget(card('a'), null, byTask), null)
  assert.equal(cardTaskId(card('a')), 'a')
})

test('snoozed cards leave Needs you for their group, soonest first, and leave its counts', () => {
  const groups = [
    { name: 'To do', cards: [card('t', { column: 'To do', owner: 'human' })] },
    { name: 'Needs you', cards: [card('a'), card('b'), card('c'), card('d')] }
  ]
  const hidden = card('h')
  const snoozes = { a: { until: null }, c: { until: LATER }, d: { until: '2026-12-02T16:00:00Z' }, h: { until: null } }
  const snoozedOf = entry => snoozes[entry.id] ?? null
  const all = [...groups.flatMap(group => group.cards), hidden]
  const result = splitSnoozed(groups, { total: 5, hidden: 1, reveal: null }, all, snoozedOf)
  assert.equal(result.groups[0], groups[0])
  assert.deepEqual(result.groups[1].cards.map(entry => entry.id), ['b'])
  assert.deepEqual(result.snoozed.map(entry => [entry.card.id, entry.until]), [['d', '2026-12-02T16:00:00Z'], ['c', LATER], ['a', null]])
  assert.deepEqual(result.needsYou, { total: 1, hidden: 0, reveal: null })
})

test('nothing snoozed leaves the board as it was', () => {
  const groups = [{ name: 'Needs you', cards: [card('a')] }]
  const needsYou = { total: 1, hidden: 0, reveal: null }
  const result = splitSnoozed(groups, needsYou, groups[0].cards, () => null)
  assert.equal(result.groups, groups)
  assert.equal(result.needsYou, needsYou)
  assert.deepEqual(result.snoozed, [])
  // No view answer yet: no counts to correct, the group still forms.
  assert.equal(splitSnoozed(groups, null, groups[0].cards, () => ({ until: null })).needsYou, null)
})

test('the split comes before the title search, so a snoozed card never counts as hidden by it', async () => {
  const { searchColumns } = await import('../src/lib/search.js')
  const titled = (id, title) => card(id, { source: { title } })
  const groups = [{ name: 'Needs you', cards: [titled('a', 'Paint the shed'), titled('b', 'Book the dentist'), titled('c', 'Pick a poster color')] }]
  const split = splitSnoozed(groups, { total: 3, hidden: 0, reveal: null }, groups[0].cards, entry => (entry.id === 'c' ? { until: null } : null))
  const searched = searchColumns(split.groups, 'dentist')
  assert.deepEqual(searched.groups[0].cards.map(entry => entry.id), ['b'])
  assert.equal(searched.hiddenAttention, 1)
  assert.equal(split.needsYou.total, 2)
})

test('a refused snooze says why in plain words', () => {
  assert.equal(snoozeRefusal({ status: 'ok' }), null)
  assert.equal(snoozeRefusal({ status: 'conflict', reason: 'attention_changed' }), 'This task changed, so it needs you again.')
  assert.equal(snoozeRefusal({ status: 'attention', reason: 'snooze_in_past' }), 'That time has already passed.')
  assert.equal(snoozeRefusal(undefined), "Couldn't snooze this task. Try again.")
})

test("a task's requests go out one after another, in the order they were made", async () => {
  const queues = new Map()
  const sent = []
  let answerWake
  const wake = inTurn(queues, 'a', () => {
    sent.push('wake')
    return new Promise(resolve => (answerWake = resolve))
  })
  const again = inTurn(queues, 'a', () => (sent.push('snooze'), 'snoozed'))
  const other = inTurn(queues, 'b', () => (sent.push('other'), 'other'))
  assert.equal(await other, 'other')
  assert.deepEqual(sent, ['wake', 'other'])
  answerWake('woken')
  assert.deepEqual([await wake, await again], ['woken', 'snoozed'])
  assert.deepEqual(sent, ['wake', 'other', 'snooze'])
  // A failed request still lets the next one go, and an empty line is forgotten.
  await assert.rejects(inTurn(queues, 'a', () => Promise.reject(new Error('offline'))))
  assert.equal(await inTurn(queues, 'a', () => 'next'), 'next')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(queues.size, 0)
})
