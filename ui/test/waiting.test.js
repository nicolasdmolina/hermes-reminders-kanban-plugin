import assert from 'node:assert/strict'
import test from 'node:test'

import { waitingTasks } from '../src/lib/attention.js'
import { agentState, placeCards } from '../src/lib/placement.js'
import { HELD, SOURCE_WAIT } from '../src/lib/reconciliation.js'
import { feedSince, PAUSED_WHY, plainLine, REASONS, waitingOn, waitLabel } from '../src/lib/waiting.js'

const SINCE = '2026-12-02T09:00:00+00:00'
const AT = Date.parse(SINCE)
const row = (status, extra = {}) => ({ task_id: 't1', status, expected: { id: 'r1' }, ...extra })
const live = (state, required, extra = {}) => ({ task_id: 't1', state, required_action: required, waiting_since: SINCE, history: { runs: [], summary: null }, ...extra })
const question = text => ({ kind: 'question', token: 'o:1', payload: { reason: text } })
const result = text => ({ kind: 'result', token: 'o:2', payload: { summary: text } })
const on = (r, l = null) => {
  const state = agentState(r, null, l)
  return { waitingText: state.waitingText, waitingSince: state.waitingSince }
}

test('a question card carries the question Hermes asked as one plain line, and when it asked', () => {
  const asked = live('question', 'reply', { attention: question('Which **blue** do you want?\n\n- Navy\n- `#0000ff`') })
  assert.deepEqual(on(row('question'), asked), { waitingText: 'Which blue do you want? Navy #0000ff', waitingSince: AT })
})

test('without the current question in the read, the run that asked still says it', () => {
  const runs = [{ id: 1, outcome: 'blocked', summary: 'Which blue?', ended_at: 1 }, { id: 2, outcome: 'scheduled', summary: null }]
  assert.equal(on(row('question'), live('question', 'reply', { history: { runs } })).waitingText, 'Which blue?')
})

test("a review card carries the result's summary", () => {
  assert.equal(on(row('result'), live('result', 'review', { attention: result('Painted it [navy](https://example.com).') })).waitingText, 'Painted it navy.')
  assert.equal(on(row('result'), live('result', 'review', { history: { runs: [], summary: 'Done earlier.' } })).waitingText, 'Done earlier.')
})

test("a result's table reads as its words on the card, never as pipes and dashes", () => {
  const table = '## Paint\n\n| Brand | Price |\n| --- | ---: |\n| **Harbor** | $42 |\n\nDone.'
  assert.equal(on(row('result'), live('result', 'review', { attention: result(table) })).waitingText, 'Paint Brand Price Harbor $42 Done.')
  // The summary reaches the card cut to a length, which can fall inside a row.
  assert.equal(plainLine('| Brand | Price |\n| --- | --- |\n| Harbor | $42 |\n| North'), 'Brand Price Harbor $42 North')
  assert.equal(plainLine('| Brand | Price |\n| --- | --- |\n| Harbor | $42 |\n| '), 'Brand Price Harbor $42')
})

test('a result that opens with a long link reads as its words, though its event holds only the first 400 characters', () => {
  const full = `[The paint guide](https://example.com/${'a'.repeat(420)}) has the numbers.\n\n- **Harbor** covers best`
  const cut = result(full.slice(0, 400))
  // The event's cut falls inside the link, before its closing bracket.
  assert.match(plainLine(cut.payload.summary), /\]\(https:/)
  assert.equal(on(row('result'), live('result', 'review', { attention: cut, history: { runs: [], summary: full } })).waitingText, 'The paint guide has the numbers. Harbor covers best')
  // A long result's line stays short on the card.
  const long = `${'word '.repeat(300)}end`
  assert.equal(on(row('result'), live('result', 'review', { attention: result(long.slice(0, 400)), history: { runs: [], summary: long } })).waitingText.length, 400)
  // A summary that is some other text is not this event's whole text.
  assert.equal(on(row('result'), live('result', 'review', { attention: result('Painted it.'), history: { runs: [], summary: 'An older result.' } })).waitingText, 'Painted it.')
})

test('a failed card says why, at its check and its retry: how the last attempt ended, or why Accept was refused', () => {
  const check = { recovery: { run_id: 1, cause: 'ordinary', action: 'reconcile', reconciliation: 'required' } }
  const checking = agentState(row('failed'), null, live('failed', 'reconcile', check))
  assert.equal(checking.label, 'Needs a check')
  assert.equal(checking.waitingText, REASONS.failed)
  assert.equal(on(row('ready'), live('ready', 'reconcile', check)).waitingText, REASONS.failed)
  // An account problem says what Hermes waits for, in the recovery's own words.
  const balance = agentState(row('failed'), null, live('failed', 'retry', { recovery: { run_id: 1, action: 'fund_account' } }))
  assert.equal(balance.label, 'Balance empty')
  assert.equal(balance.waitingText, balance.recovery.line.text)
  assert.match(balance.waitingText, /Add funds/)
  assert.equal(on(row('failed'), live('failed', 'retry')).waitingText, REASONS.failed)
  const late = { history: { runs: [{ id: 1, outcome: 'timed_out' }, { id: 2, outcome: 'scheduled' }] } }
  assert.equal(on(row('failed'), live('failed', 'retry', late)).waitingText, REASONS.timed_out)
  const refused = { run_id: 3, kind: 'stale', reason: 'Hermes answered a newer message after this. Retry to update the result.' }
  assert.equal(on(row('result'), live('result', 'retry', { accept_refused: refused })).waitingText, refused.reason)
})

test('a paused card says what paused it, whether Resume or a check comes next', () => {
  const paused = (reason, extra = {}) => row('paused', { guard: { status: 'paused', reason, ...extra } })
  const changed = agentState(paused('instructions_changed', { reconciliation: 'required' }), null, live('paused', 'resume'))
  assert.equal(changed.action, 'reconcile')
  assert.equal(changed.waitingText, PAUSED_WHY.instructions_changed)
  assert.equal(on(paused('instructions_changed', { reconciliation: 'resolved' }), live('paused', 'resume')).waitingText, PAUSED_WHY.instructions_changed)
  assert.equal(on(paused('source_ineligible'), live('paused', 'resume')).waitingText, PAUSED_WHY.source_ineligible)
  assert.equal(on(paused('source_unavailable'), live('paused', 'resume')).waitingText, SOURCE_WAIT.line)
  assert.equal(on(paused('missing_identity'), live('paused', 'resume')).waitingText, HELD.missing_identity.line)
  assert.equal(on(row('paused'), live('paused', 'resume')).waitingText, REASONS.paused)
})

test('other Needs you cards show no line but keep their wait', () => {
  const unsure = row('needs_reconciliation', { waiting_since: SINCE })
  assert.deepEqual(on(unsure), { waitingText: null, waitingSince: AT })
})

test('the live read decides the start, an explicit null included; else the row', () => {
  assert.equal(on(row('question', { waiting_since: '2026-12-01T00:00:00Z' }), live('question', 'reply')).waitingSince, AT)
  assert.equal(on(row('question', { waiting_since: SINCE }), live('question', 'reply', { waiting_since: null })).waitingSince, null)
  assert.equal(on(row('question', { waiting_since: SINCE })).waitingSince, AT)
  assert.equal(on(row('question', { waiting_since: 'soon' })).waitingSince, null)
})

test('cards outside Needs you carry neither', () => {
  for (const [r, l] of [[row('active'), live('active', null)], [row('ready'), null], [row('done', { waiting_since: SINCE }), null], [row('stopped'), null]]) {
    assert.deepEqual(on(r, l), { waitingText: null, waitingSince: null })
  }
  // A source wait sits in In progress, whatever the row says.
  const outage = row('question', { guard: { status: 'waiting_source' }, waiting_since: SINCE })
  assert.deepEqual(on(outage, live('question', null, { wait_reason: 'source_unavailable', attention: question('Which?') })), { waitingText: null, waitingSince: null })
  assert.deepEqual(waitingOn({ column: 'In progress', action: 'reply' }, row('question'), live('question', 'reply')), { waitingText: null, waitingSince: null })
})

test('placed Needs you cards carry the line and the start on card.agent', () => {
  const cards = [{ id: 'c1', column: 'In progress', source: { id: 'r1', title: 'Paint the fence' } }]
  const [card] = placeCards(cards, { tasks: [row('active')] }, [live('question', 'reply', { attention: question('Which blue?') })])
  assert.equal(card.column, 'Needs you')
  assert.equal(card.agent.waitingText, 'Which blue?')
  assert.equal(card.agent.waitingSince, AT)
})

test('menu entries carry the same start', () => {
  const read = { status: 'ok', cursor: 1, events: [], needs_you_count: 1, tasks: [{ ...live('question', 'reply', { attention: question('Which?') }), history: { task: { title: 'Paint' } } }] }
  assert.equal(waitingTasks(read)[0].since, AT)
  assert.equal(feedSince({ waiting_since: null }), null)
})

test('plain lines drop Markdown and keep the words', () => {
  assert.equal(plainLine('# Plan\nUse *two* coats.\n\n1. Sand\n2. Paint'), 'Plan Use two coats. Sand Paint')
  assert.equal(plainLine('- Prep\n  - Sand\n\n  Let it *dry*.\n  - Prime'), 'Prep Sand Let it dry. Prime')
  assert.equal(plainLine('- Harbor\n  - Two **coats**\n- Northline'), 'Harbor Two coats Northline')
  assert.equal(plainLine(''), '')
})

test('the wait reads in the host words: now under a minute, else its formatter', () => {
  const labels = { ageNow: 'now' }
  const calls = []
  const formatAgo = (from, given, now) => (calls.push([from, given, now]), `${Math.floor((now - from) / 60_000)}m ago`)
  assert.equal(waitLabel(null, AT, formatAgo, labels), null)
  assert.equal(waitLabel(AT, AT + 59_000, formatAgo, labels), 'now')
  // A start a little ahead of this clock (another Mac's) is just now, never negative.
  assert.equal(waitLabel(AT + 5_000, AT, formatAgo, labels), 'now')
  assert.equal(waitLabel(AT, AT + 5 * 60_000, formatAgo, labels), '5m ago')
  assert.deepEqual(calls, [[AT, labels, AT + 5 * 60_000]])
})
