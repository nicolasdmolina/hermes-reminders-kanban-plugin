import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  attentionFor,
  blockedPath, chatCommandsPath, chatModelPath, chatPath, mentionsPath,
  occurrenceHolds,
  replyAttention,
  classifyLinkError,
  draftKey,
  followPlan,
  inputMode,
  LINK_PROBLEMS,
  nextSubmission,
  pageEntry,
  linkParts,
  pendingReply,
  scrollKey,
  scrollPlan,
  sentReply,
  threadLatest,
  notesWithoutLink,
  pagePath,
  parseTaskLink,
  resolverPath,
  sourceIdFor,
  settledSubmission, submissionOutcome,
  taskLinkOf,
  taskView,
  threadOf,
  cancelledLabel,
  startedLabel,
  resultTexts
} from '../src/lib/task-link.js'

const OWNER = '307e8bbb-424c-49fb-89cf-058fe70dc685'
const LINK = '0c5d072d-e29e-4e30-ad4d-c387f7cdc113'

test('parses the page link the backend mints', () => {
  const dest = parseTaskLink(`https://owner.example/reminders?owner=${OWNER}&link=${LINK}&profile=work`)
  assert.deepEqual({ ...dest, url: undefined }, { owner: OWNER, link: LINK, profile: 'work', occurrence: null, url: undefined })
})

test('parses the older JSON resource link and defaults the profile', () => {
  const dest = parseTaskLink(`https://owner.example/api/plugins/reminders-kanban/task-links/${OWNER}/${LINK}`)
  assert.equal(dest.owner, OWNER)
  assert.equal(dest.link, LINK)
  assert.equal(dest.profile, 'default')
})

test('rejects other URLs and unsafe ids', () => {
  assert.equal(parseTaskLink('https://example.com/'), null)
  assert.equal(parseTaskLink('not a url at all ::'), null)
  assert.equal(parseTaskLink(`https://x/reminders?owner=${OWNER}`), null)
  assert.equal(parseTaskLink('https://x/reminders?owner=a%2Fb&link=c'), null)
  assert.equal(parseTaskLink(undefined), null)
})

test('finds the link in the URL field, else the last Open in Hermes line', () => {
  const url = `https://o.example/reminders?owner=${OWNER}&link=${LINK}&profile=default`
  assert.equal(taskLinkOf({ url, notes: '' }).link, LINK)
  assert.equal(taskLinkOf({ url: 'https://other.example', notes: `Buy milk\n\nOpen in Hermes: ${url}` }).owner, OWNER)
  assert.equal(taskLinkOf({ url: null, notes: 'Open in Hermes: https://nope.example/x' }), null)
  assert.equal(taskLinkOf(null), null)
})

test('hides only the task link line from notes', () => {
  assert.equal(notesWithoutLink('Buy milk\n\nOpen in Hermes: https://o.example/reminders?owner=a&link=b'), 'Buy milk')
  assert.equal(notesWithoutLink('Open in Hermes: https://o.example/reminders?owner=a&link=b'), '')
  assert.equal(notesWithoutLink('Keep this\nand this'), 'Keep this\nand this')
  assert.equal(notesWithoutLink(null), '')
  assert.equal(notesWithoutLink('Instructions: Open in Hermes: Settings > Account'), 'Instructions: Open in Hermes: Settings > Account')
  assert.equal(notesWithoutLink('Open in Hermes: Settings'), 'Open in Hermes: Settings')
})

test('builds resolver and page paths for a destination and occurrence', () => {
  const dest = { owner: OWNER, link: LINK, profile: 'default', occurrence: null }
  assert.equal(resolverPath(dest), `/task-links/${OWNER}/${LINK}?profile=default`)
  assert.equal(resolverPath(dest, 'occ-1'), `/task-links/${OWNER}/${LINK}?profile=default&occurrence=occ-1`)
  assert.equal(pagePath(dest, 'occ-1'), `/reminders?owner=${OWNER}&link=${LINK}&profile=default&occurrence=occ-1`)
})

const resolved = (overrides = {}) => ({
  status: 'resolved',
  destination: { owner_id: OWNER, link_id: LINK, occurrence_id: null },
  binding: { board: 'rk-test-08', task: 't_1', profile: 'default' },
  current_occurrence_id: 'occ-2',
  selected_occurrence_id: 'occ-2',
  historical: false,
  occurrence_ids: ['occ-1', 'occ-2'],
  state: 'question',
  actions: ['comment', 'resume'],
  question: 'Which color?',
  result: null,
  comments: [
    { id: 1, author: 'hermes', body: 'older', created_at: 10 },
    { id: 2, author: 'reminders-kanban:abc', body: 'newer', created_at: 20 }
  ],
  attempts: [
    { id: 5, outcome: 'blocked', summary: 'first', started_at: 100, session_id: 's1' },
    { id: 9, outcome: null, summary: 'second', started_at: 200, session_id: 's2' }
  ],
  transcript_mode: 'read_only',
  ...overrides
})

test('puts the current question first and history newest first', () => {
  const view = taskView(resolved())
  assert.equal(view.kind, 'resolved')
  assert.deepEqual(view.current, { kind: 'question', text: 'Which color?' })
  assert.deepEqual(view.attempts.map(a => [a.id, a.number, a.sessionId]), [[9, 2, 's2'], [5, 1, 's1']])
  assert.deepEqual(view.comments.map(c => [c.body, c.fromYou]), [['newer', true], ['older', false]])
  assert.equal(view.taskId, 't_1')
  assert.equal(inputMode(view), 'reply')
  assert.deepEqual(view.occurrences.map(o => o.current), [false, true])
})

test('marks the host approval step and names a running attempt', () => {
  const view = taskView(
    resolved({
      attempts: [
        { id: 1, outcome: 'review_requested', summary: 'Blue', started_at: 1 },
        { id: 2, outcome: 'completed', summary: 'Review approved without additional evidence.', metadata: { approval: 'manual' }, started_at: 2 },
        { id: 3, outcome: null, status: 'running', started_at: 3 }
      ]
    })
  )
  assert.deepEqual(view.attempts.map(a => [a.id, a.outcome, a.accepted]), [[3, 'running', false], [2, 'completed', true], [1, 'review_requested', false]])
})

test('shows a result for review, and a done result without input', () => {
  const review = taskView(resolved({ state: 'result', actions: ['accept', 'request_changes'], question: null, result: 'Blue' }))
  assert.deepEqual(review.current, { kind: 'result', text: 'Blue' })
  assert.equal(inputMode(review), 'review')
  const done = taskView(resolved({ state: 'done', actions: [], question: null, result: 'Blue' }))
  assert.deepEqual(done.current, { kind: 'result', text: 'Blue' })
  assert.equal(inputMode(done), null)
})

test('historical occurrences are read-only even if actions were sent', () => {
  const view = taskView(resolved({ historical: true, selected_occurrence_id: 'occ-1', actions: ['comment'] }))
  assert.deepEqual(view.actions, [])
  assert.equal(inputMode(view), null)
})

test('maps resolver failures to problem screens', () => {
  assert.equal(taskView({ status: 'sign_in_required' }).kind, 'sign_in')
  assert.equal(taskView({ status: 'wrong_owner' }).kind, 'wrong_owner')
  assert.equal(taskView({ status: 'not_found' }).kind, 'not_found')
  assert.equal(taskView({ status: 'unavailable_owner' }).kind, 'unavailable')
  assert.equal(taskView(undefined).kind, 'unavailable')
})

test('only problems a retry can fix offer Try again', () => {
  assert.equal(LINK_PROBLEMS.wrong_owner.action, null)
  assert.equal(LINK_PROBLEMS.not_found.action, null)
  assert.equal(LINK_PROBLEMS.unavailable.action, 'Try again')
})

test('maps request failures: auth, missing backend, and anything else is unavailable', () => {
  assert.equal(classifyLinkError(new Error('401: {"status":"sign_in_required"}')), 'sign_in')
  assert.equal(classifyLinkError({ statusCode: 403 }), 'sign_in')
  assert.equal(classifyLinkError(new Error('404: Not Found')), 'backend_missing')
  assert.equal(classifyLinkError(new TypeError('Failed to fetch')), 'unavailable')
  assert.equal(classifyLinkError(new Error('502: bad gateway')), 'unavailable')
  assert.equal(classifyLinkError({ name: 'SupersededError' }), 'superseded')
})

test('takes the submission token from the attention feed for this task only', () => {
  const feed = { status: 'ok', tasks: [{ task_id: 't_0', attention: { token: 'x' } }, { task_id: 't_1', attention: { token: 'k:42' } }] }
  assert.equal(attentionFor(feed, 't_1').token, 'k:42')
  assert.equal(attentionFor(feed, 't_9').token, null)
  assert.equal(attentionFor({ status: 'setup_required' }, 't_1').available, false)
  assert.equal(sourceIdFor({ tasks: [{ task_id: 't_1', expected: { id: 'src' } }] }, 't_1'), 'src')
  assert.equal(sourceIdFor({ tasks: [] }, 't_1'), null)
})

test('drafts are keyed by destination, occurrence and action', () => {
  const dest = { owner: 'o', link: 'l' }
  assert.equal(draftKey(dest, 'occ', 'reply'), 'rk-task-draft:o:l:occ:reply')
  assert.equal(draftKey(dest, null, 'reply'), 'rk-task-draft:o:l:current:reply')
})

test('an unanswered submission is replayed unchanged even after the draft is edited', () => {
  const pending = { key: 'k1', token: 't:1', text: 'Blue' }
  assert.deepEqual(nextSubmission(pending, 't:1', 'Green, actually', () => 'fresh'), pending)
  assert.deepEqual(nextSubmission(pending, 't:2', ' Green ', () => 'fresh'), { key: 'fresh', token: 't:2', text: 'Green' })
  assert.deepEqual(nextSubmission(null, 't:1', 'Blue', () => 'fresh'), { key: 'fresh', token: 't:1', text: 'Blue' })
  // The box's files go with a new submission, as descriptors only; a replay keeps its own.
  const plan = { id: 'f1', kind: 'file', name: 'plan.md', size: 3, type: 'text/markdown', missing: true }
  const made = nextSubmission(null, 't:1', '', () => 'fresh', [plan])
  assert.deepEqual(made, { key: 'fresh', token: 't:1', text: '', files: [{ id: 'f1', kind: 'file', name: 'plan.md', size: 3, type: 'text/markdown' }] })
  assert.equal(nextSubmission(made, 't:1', 'Other', () => 'again', []), made)
})

test('submission outcomes keep the draft and key whenever the reply may not have landed', () => {
  assert.deepEqual(submissionOutcome({ status: 'submitted' }, 'reply'), { kind: 'sent', keepDraft: false, reread: true })
  const accepted = { status: 'ok', tasks: [{ task_id: 't_1', status: 'done', completion: { status: 'completed' } }] }
  assert.equal(submissionOutcome(accepted, 'accept', 't_1').kind, 'sent')
  const unsettled = { status: 'ok', tasks: [{ task_id: 't_1', status: 'needs_reconciliation', completion: { status: 'needs_reconciliation' } }] }
  assert.equal(submissionOutcome(unsettled, 'accept', 't_1').kind, 'pending')
  assert.equal(submissionOutcome(unsettled, 'accept', 't_1').keepDraft, true)
  assert.equal(submissionOutcome({ status: 'ok', tasks: [{ task_id: 't_1', status: 'result' }] }, 'accept', 't_1').kind, 'failed')
  assert.equal(submissionOutcome(accepted, 'accept', 't_other').kind, 'failed')
  assert.equal(submissionOutcome({ status: 'conflict', reason: 'attention_changed' }, 'reply').keepDraft, true)
  assert.equal(submissionOutcome({ status: 'conflict', reason: 'attention_already_submitted' }, 'reply').kind, 'already')
  assert.equal(submissionOutcome({ status: 'conflict', reason: 'attention_already_submitted' }, 'reply').keepDraft, true, 'the words that lost never went')
  const busy = submissionOutcome({ status: 'attention', reason: 'worker_still_alive' }, 'reply')
  assert.equal(busy.sameKey, true)
  assert.equal(busy.keepDraft, true)
  assert.equal(submissionOutcome({ status: 'needs_reconciliation' }, 'reply').sameKey, true)
  assert.equal(submissionOutcome({ status: 'attention', reason: 'source_veto' }, 'request_changes').kind, 'veto')
  // Reminders unreadable is not a change to the reminder.
  assert.match(submissionOutcome({ status: 'attention', reason: 'source_veto', task: { wait_reason: 'source_unavailable' } }, 'reply').message, /can't read Reminders/)
  assert.match(submissionOutcome({ status: 'attention', reason: 'source_veto' }, 'reply').message, /changed in Apple Reminders/)
  assert.equal(submissionOutcome(undefined, 'reply').kind, 'failed')
})

test('the conversation is oldest first, says each thing once and hides internal run text', () => {
  const view = taskView(
    resolved({
      state: 'result',
      actions: ['accept', 'request_changes'],
      question: null,
      result: 'Blue, larger title',
      comments: [
        { id: 1, author: 'reminders-kanban:k1', body: 'Blue', created_at: 30 },
        { id: 2, author: 'someone', body: 'FYI', created_at: 31 }
      ],
      attempts: [
        { id: 1, outcome: 'rate_limited', summary: null, error: 'pid 9 exited rate-limited', started_at: 10, ended_at: 12 },
        { id: 2, outcome: 'blocked', summary: 'Which color?', started_at: 20, ended_at: 25 },
        { id: 3, outcome: 'review_requested', summary: 'Blue, larger title', started_at: 40, ended_at: 45 }
      ]
    })
  )
  const thread = threadOf(view)
  assert.deepEqual(
    thread.map(item => [item.type, item.text ?? item.label]),
    [
      ['activity', 'Waited for capacity'],
      ['activity', 'Worked for 5s'],
      ['hermes', 'Which color?'],
      ['you', 'Blue'],
      ['comment', 'FYI'],
      ['activity', 'Worked for 5s'],
      ['hermes', 'Blue, larger title']
    ]
  )
  assert.equal(thread.at(-1).current, true)
  assert.equal(thread.filter(item => item.current).length, 1)
  assert.ok(!thread.some(item => /pid/.test(item.text)))
})

test('a message typed in the chat reads as yours, and a stop says it cancelled the queue', () => {
  const view = taskView(
    resolved({
      state: 'stopped',
      actions: [],
      question: null,
      result: null,
      comments: [],
      attempts: [
        { id: 1, outcome: 'review_requested', summary: 'Painted it.', started_at: 1, ended_at: 2 },
        { id: 2, outcome: 'review_requested', summary: 'Not yet, give it an hour.', metadata: { typed: { admission: 'a', text: 'Is the deck dry yet?' } }, started_at: 10, ended_at: 12 },
        { id: 3, outcome: 'reclaimed', summary: null, metadata: { typed: { admission: 'b', text: 'Paint the rail too' }, stop_cancelled: 2 }, started_at: 20, ended_at: 25 }
      ]
    })
  )
  assert.deepEqual(threadOf(view).map(item => [item.type, item.text ?? item.label]), [
    ['activity', 'Worked for 1s'],
    ['hermes', 'Painted it.'],
    ['you', 'Is the deck dry yet?'],
    ['activity', 'Worked for 2s'],
    ['hermes', 'Not yet, give it an hour.'],
    ['you', 'Paint the rail too'],
    ['activity', 'Stopped'],
    ['activity', 'Your 2 queued messages were cancelled too']
  ])
  assert.equal(cancelledLabel(1), 'Your queued message was cancelled too')
  assert.deepEqual(resultTexts(view), ['Painted it.', 'Not yet, give it an hour.'])
})

test('a stop says when Hermes started a waiting message before the stop reached it', () => {
  const attempts = [
    { id: 1, outcome: 'reclaimed', summary: null, stop_progress: 'verified', metadata: { stop_cancelled: 1, stop_started: 1 }, started_at: 20, ended_at: 25 }
  ]
  const lines = threadOf(taskView(resolved({ state: 'stopped', actions: [], question: null, result: null, comments: [], attempts })))
    .filter(item => item.type === 'activity')
    .map(item => [item.label, item.board ?? null])
  assert.deepEqual(lines, [['Stopped', null], ['Your queued message was cancelled too', 'cancelled'], ['Your queued message started before the stop reached it', 'started']])
  assert.equal(startedLabel(2), 'Your 2 queued messages started before the stop reached them')
})

test('a stop names the waiting message Hermes ran, in its own words cut to a line (Sol round 4, T1)', () => {
  const long = `Use the red paint from the shed, the one on the top shelf behind the ladder.\nThen do the gate.`
  const lines = said => threadOf(taskView(resolved({ state: 'needs_reconciliation', actions: [], question: null, result: null, comments: [], attempts: [
    { id: 1, outcome: 'reclaimed', summary: null, stop_progress: 'unverified', metadata: { stop_started: said.length, stop_started_said: said }, started_at: 20, ended_at: 25 }
  ] }))).filter(item => item.board === 'started').map(item => item.label)
  assert.deepEqual(lines([{ admission: 'b', text: 'Use red' }]), ['Your queued message “Use red” started before the stop reached it'])
  assert.deepEqual(lines([{ admission: 'b', text: 'Use red' }, { admission: 'c', text: long }]), [
    'Your 2 queued messages started before the stop reached them: “Use red”, “Use the red paint from the shed, the one on the top shelf b…”'
  ])
  // Words the verdict does not have are never guessed.
  assert.equal(startedLabel(1, [{ admission: 'b', text: null }]), 'Your queued message started before the stop reached it')
})

test('a stop Hermes gave up on still says what it withdrew; one still clearing says nothing yet', () => {
  const attempts = progress => [
    { id: 1, outcome: 'review_requested', summary: 'Painted it.', started_at: 1, ended_at: 2 },
    { id: 2, outcome: 'reclaimed', summary: null, stop_progress: progress, metadata: progress === 'stopping' ? {} : { stop_cancelled: 1 }, started_at: 20, ended_at: 25 }
  ]
  const lines = progress => threadOf(taskView(resolved({ state: 'stopped', actions: [], question: null, result: null, comments: [], attempts: attempts(progress) })))
    .filter(item => item.type === 'activity')
    .map(item => [item.label, item.board ?? null])
  assert.deepEqual(lines('unverified'), [['Worked for 1s', null], ['Worked for 5s', null], ['Your queued message was cancelled too', 'cancelled']])
  assert.deepEqual(lines('verified'), [['Worked for 1s', null], ['Stopped', null], ['Your queued message was cancelled too', 'cancelled']])
  assert.deepEqual(lines('stopping'), [['Worked for 1s', null]])
})

test('the approval step reads as You accepted and a missing current message is added once', () => {
  const view = taskView(
    resolved({
      state: 'done',
      actions: [],
      question: null,
      result: 'Final',
      comments: [],
      attempts: [
        { id: 1, outcome: 'review_requested', summary: 'Final', started_at: 1, ended_at: 2 },
        { id: 2, outcome: 'completed', summary: 'Review approved without additional evidence.', metadata: { approval: 'manual' }, started_at: 3, ended_at: 4 }
      ]
    })
  )
  assert.deepEqual(threadOf(view).map(item => [item.type, item.text ?? item.label]), [
    ['activity', 'Worked for 1s'],
    ['hermes', 'Final'],
    ['activity', 'Accepted']
  ])
  const asked = taskView(resolved({ attempts: [], comments: [] }))
  assert.deepEqual(threadOf(asked).map(item => [item.type, item.text, item.current]), [['hermes', 'Which color?', true]])
  assert.deepEqual(threadOf({ kind: 'sign_in' }), [])
})

test('replies in the same second keep the order they were sent', () => {
  const view = taskView(
    resolved({
      comments: [
        { id: 1, author: 'reminders-kanban:a', body: 'First', created_at: 50 },
        { id: 2, author: 'reminders-kanban:b', body: 'Second', created_at: 50 }
      ],
      attempts: []
    })
  )
  assert.deepEqual(threadOf(view).filter(item => item.type === 'you').map(item => item.text), ['First', 'Second'])
})

test('a sent reply shows as pending until the task holds your copy of it', () => {
  const thread = [
    { type: 'hermes', text: 'Blue or green?' },
    { type: 'you', text: 'Blue, with a white title.' }
  ]
  assert.equal(pendingReply(null, thread), null)
  assert.equal(pendingReply(sentReply('  ', thread), thread), null)
  const larger = sentReply('Make the title larger.', thread)
  assert.deepEqual(pendingReply(larger, thread), { text: 'Make the title larger.', attachments: [] })
  assert.equal(pendingReply(larger, [...thread, { type: 'you', text: 'Make the title larger. ' }]), null)
  // Hermes saying the same words is not your copy.
  assert.deepEqual(pendingReply(sentReply('Blue or green?', thread), thread), { text: 'Blue or green?', attachments: [] })
  // A repeated answer stays pending until its own new comment arrives.
  const again = sentReply('Blue, with a white title.', thread)
  assert.deepEqual(pendingReply(again, thread), { text: 'Blue, with a white title.', attachments: [] })
  assert.equal(pendingReply(again, [...thread, { type: 'you', text: 'Blue, with a white title.' }]), null)
})

test('a reply sent with files is pending until a copy with the same files arrives', () => {
  const plan = { id: 'f1', kind: 'file', name: 'plan.md', size: 3, type: 'text/markdown' }
  const shot = { id: 'f2', kind: 'image', name: 'shot.png', size: 9, type: 'image/png' }
  const thread = [{ type: 'hermes', text: 'Which shade?' }, { type: 'you', text: 'This one' }]
  // Files alone are something sent; the pending message carries their names, never their bytes.
  const alone = sentReply('  ', thread, [plan, shot])
  assert.deepEqual(alone, { text: '', files: [{ kind: 'file', name: 'plan.md' }, { kind: 'image', name: 'shot.png' }], seen: 0 })
  assert.deepEqual(pendingReply(alone, thread), { text: '', attachments: alone.files })
  assert.equal(pendingReply(alone, [...thread, { type: 'you', text: '', attachments: alone.files }]), null)
  // The same words without the files are not this reply's copy.
  const said = sentReply('This one', thread, [plan])
  assert.equal(said.seen, 0)
  assert.deepEqual(pendingReply(said, [...thread, { type: 'you', text: 'This one' }]), { text: 'This one', attachments: [{ kind: 'file', name: 'plan.md' }] })
  assert.equal(pendingReply(said, [...thread, { type: 'you', text: 'This one', attachments: [{ kind: 'file', name: 'plan.md' }] }]), null)
})

test('a reply comment keeps the names of what went with it', () => {
  const view = taskView(
    resolved({
      comments: [
        { id: 1, author: 'reminders-kanban:a', body: '', created_at: 50, attachments: [{ kind: 'image', name: 'shot.png' }] },
        { id: 2, author: 'reminders-kanban:b', body: 'Plain', created_at: 51 }
      ],
      attempts: []
    })
  )
  const yours = threadOf(view).filter(item => item.type === 'you')
  assert.deepEqual(yours.map(item => [item.text, item.attachments ?? null]), [['', [{ kind: 'image', name: 'shot.png' }]], ['Plain', null]])
})

test('the browser keeps links in message text clickable', () => {
  assert.deepEqual(linkParts('No links here.'), ['No links here.'])
  assert.deepEqual(linkParts('See [the report](https://example.test/r?a=1) now.'), [
    'See ',
    { href: 'https://example.test/r?a=1', label: 'the report' },
    ' now.'
  ])
  assert.deepEqual(linkParts('Saved to https://example.test/a.png.'), [
    'Saved to ',
    { href: 'https://example.test/a.png', label: 'https://example.test/a.png' },
    '.'
  ])
  // Balanced parentheses stay in the target, in both forms.
  assert.deepEqual(linkParts('[Mercury](https://en.wikipedia.org/wiki/Mercury_(planet))'), [
    { href: 'https://en.wikipedia.org/wiki/Mercury_(planet)', label: 'Mercury' }
  ])
  assert.deepEqual(linkParts('(see https://en.wikipedia.org/wiki/Mercury_(planet)).'), [
    '(see ',
    { href: 'https://en.wikipedia.org/wiki/Mercury_(planet)', label: 'https://en.wikipedia.org/wiki/Mercury_(planet)' },
    ').'
  ])
  // Only http(s) targets become links.
  assert.deepEqual(linkParts('[x](javascript:alert(1))'), ['[x](javascript:alert(1))'])
})

test('the thread scroll follows the council spec', () => {
  // Opening: back where you were this session, else at the newest message.
  assert.equal(scrollPlan({ opened: false, saved: null }), 'bottom')
  assert.equal(scrollPlan({ opened: false, saved: 120 }), 'restore')
  assert.equal(scrollPlan({ opened: false, saved: 0 }), 'restore')
  // A finished task (nothing waiting on you) opens at the top.
  assert.equal(scrollPlan({ opened: false, saved: null, finished: true }), 'top')
  // After you send: always the bottom, even while reading further up.
  assert.equal(scrollPlan({ opened: true, sent: true, newer: true, following: false }), 'bottom')
  // A new message: follow only near the bottom, else offer Jump to latest.
  assert.equal(scrollPlan({ opened: true, newer: true, following: true }), 'bottom')
  assert.equal(scrollPlan({ opened: true, newer: true, following: false }), 'behind')
  // A poll with nothing new leaves the view alone.
  assert.equal(scrollPlan({ opened: true, newer: false, following: false }), 'keep')
  assert.equal(scrollKey({ owner: 'o', link: 'l' }, null), 'rk-task-scroll:o:l:current')
})

test('the newest message is told apart by what it is, not by the row count (#12)', () => {
  // A run that settles swaps its Working and live rows for "Worked for" and the answer: the same
  // count, a newer message.
  const running = [{ kind: 'user', id: 'm2' }, { kind: 'working', id: 'working:m2' }, { kind: 'live', id: 'live:t2' }]
  const settled = [{ kind: 'user', id: 'm2' }, { kind: 'fold', id: 'fold:m2' }, { kind: 'handback', id: 'h2' }]
  assert.notEqual(threadLatest(settled), threadLatest(running))
  // The live line moving to its next step is not a new message.
  assert.equal(threadLatest([running[0], running[1], { kind: 'live', id: 'live:t3' }]), threadLatest(running))
  // A reply waiting to show, or Accept's line, is.
  assert.notEqual(threadLatest(settled, 1), threadLatest(settled))
  // The task's own record has no ids: its newest message still tells a result from a working line.
  const record = [{ type: 'you', text: 'Paint it', at: 1 }]
  assert.notEqual(
    threadLatest([...record, { type: 'hermes', kind: 'result', text: 'Painted', at: 9 }]),
    threadLatest([...record, { type: 'hermes', kind: 'note', text: 'Working on it', at: 5 }])
  )
})

test('the view follows like the regular chat: size changes keep a follower at the bottom (#12)', () => {
  // Your own scroll (the scroll range unchanged): near the bottom follows, further up holds.
  assert.deepEqual(followPlan({ following: true, range: 900, last: 900, gap: 300, scrolled: true }), { following: false, pin: false })
  assert.deepEqual(followPlan({ following: false, range: 900, last: 900, gap: 40, scrolled: true }), { following: true, pin: false })
  // A size change (a taller answer, a picture loading, a growing box or footer, the window)
  // keeps a follower at the bottom and leaves a reader where they are.
  assert.deepEqual(followPlan({ following: true, range: 1400, last: 900, gap: 500, scrolled: false }), { following: true, pin: true })
  assert.deepEqual(followPlan({ following: false, range: 1400, last: 900, gap: 1300, scrolled: false }), { following: false, pin: false })
  // The browser moving the view as the range changes is the size change, not you scrolling away.
  assert.deepEqual(followPlan({ following: true, range: 700, last: 900, gap: 300, scrolled: true }), { following: true, pin: true })
  // The bottom coming to a reader (the thread got shorter) follows from there.
  assert.deepEqual(followPlan({ following: false, range: 300, last: 900, gap: 20, scrolled: true }), { following: true, pin: false })
  // Nothing changed: nothing moves.
  assert.deepEqual(followPlan({ following: true, range: 900, last: 900, gap: 0, scrolled: false }), { following: true, pin: false })
  assert.deepEqual(followPlan({ following: false, range: 900, last: 900, gap: 600, scrolled: false }), { following: false, pin: false })
})

test('activity lines follow core chat: one line per finished run, the live run separate', async () => {
  const { formatElapsed, liveActivity, workedLabel } = await import('../src/lib/task-link.js')
  assert.equal(formatElapsed(12), '12s')
  assert.equal(formatElapsed(130), '2:10')
  assert.equal(workedLabel(0.4), 'Worked briefly')
  assert.equal(workedLabel(72), 'Worked for 1:12')
  assert.equal(workedLabel(null), 'Worked')
  const running = taskView(
    resolved({
      state: 'active',
      question: null,
      comments: [],
      attempts: [
        { id: 1, outcome: 'reclaimed', summary: null, started_at: 1, ended_at: 41 },
        { id: 2, status: 'running', outcome: null, summary: null, started_at: 100, ended_at: null }
      ]
    })
  )
  // The stopped run is one line with its duration; the running one is not a thread item.
  assert.deepEqual(threadOf(running).map(item => [item.type, item.label, item.meta]), [['activity', 'Stopped', '40s']])
  assert.deepEqual(liveActivity(running), { kind: 'working', label: 'Working', since: 100 })
  const queued = taskView(resolved({ state: 'ready', question: null, comments: [], attempts: [] }))
  assert.deepEqual(liveActivity(queued), { kind: 'queued', label: 'Waiting for a free slot', since: null })
  assert.equal(liveActivity(queued, { queuedLabel: 'Up next' }).label, 'Up next')
  // A stop the runs already show is not said twice.
  const stopped = taskView(resolved({ state: 'stopped', question: null, comments: [], attempts: [{ id: 1, outcome: 'reclaimed', started_at: 1, ended_at: 2 }] }))
  assert.equal(liveActivity(stopped), null)
  assert.equal(liveActivity(taskView(resolved({ state: 'result', question: null, result: 'R', comments: [], attempts: [] }))), null)
})

test('queued on the board wins over Hermes’ parked state; a real pause still says Paused', async () => {
  const { liveActivity } = await import('../src/lib/task-link.js')
  const parked = taskView(resolved({ state: 'paused', question: null, comments: [], attempts: [] }))
  assert.deepEqual(liveActivity(parked, { queued: true, queuedLabel: 'Waiting for a free slot' }), { kind: 'queued', label: 'Waiting for a free slot', since: null })
  assert.deepEqual(liveActivity(parked), { kind: 'paused', label: 'Paused', since: null })
})

test('what Hermes did before a stop shows above the Stopped line', () => {
  const view = taskView(
    resolved({
      state: 'stopped',
      question: null,
      binding: { board: 'b', task: 't_1', profile: 'default' },
      comments: [
        { id: 1, author: 'default', body: 'Found three sources.', created_at: 12 },
        { id: 2, author: 'someone', body: 'FYI', created_at: 13 }
      ],
      attempts: [{ id: 1, outcome: 'reclaimed', summary: 'Outline half done.', started_at: 10, ended_at: 40 }]
    })
  )
  assert.deepEqual(threadOf(view).map(item => [item.type, item.text ?? item.label]), [
    ['hermes', 'Found three sources.'],
    ['comment', 'FYI'],
    // The host's text for a stopped run ("task archived with run still active") is not Hermes speaking.
    ['activity', 'Stopped']
  ])
})

test('history across attempts: change requests and earlier results are named', () => {
  const view = taskView(
    resolved({
      state: 'result',
      actions: ['accept', 'request_changes'],
      question: null,
      result: 'Blue, title larger',
      comments: [
        { id: 1, author: 'reminders-kanban:a', body: 'Blue', created_at: 15 },
        { id: 2, author: 'reminders-kanban:b', body: 'Larger title', created_at: 25 }
      ],
      attempts: [
        { id: 1, outcome: 'blocked', summary: 'Which color?', started_at: 10, ended_at: 11 },
        { id: 2, outcome: 'review_requested', summary: 'Blue', started_at: 16, ended_at: 20 },
        { id: 3, outcome: 'review_requested', summary: 'Blue, title larger', started_at: 26, ended_at: 30 }
      ]
    })
  )
  assert.deepEqual(
    threadOf(view)
      .filter(item => item.type !== 'activity')
      .map(item => [item.type, item.text, item.asks ?? item.round ?? null]),
    [
      ['hermes', 'Which color?', null],
      ['you', 'Blue', null],
      ['hermes', 'Blue', 'earlier'],
      ['you', 'Larger title', 'changes'],
      ['hermes', 'Blue, title larger', 'latest']
    ]
  )
  // One result: no round labels.
  const once = taskView(resolved({ state: 'result', actions: ['accept'], question: null, result: 'Blue', comments: [], attempts: [{ id: 1, outcome: 'review_requested', summary: 'Blue', started_at: 1, ended_at: 2 }] }))
  assert.equal(threadOf(once).find(item => item.type === 'hermes').round, undefined)
})

// Ticket 35: a repeating reminder's occurrence answers and asks for changes with the feed's token.
test('an occurrence gets the feed token and keeps its /occurrences row', () => {
  const feed = { status: 'ok', tasks: [{ task_id: 't_1', attention: { token: 'K:42' } }] }
  const own = { key: 'K', review: false, question: true }
  const merged = replyAttention(attentionFor(feed, 't_1'), own)
  assert.equal(merged.available, true)
  assert.equal(merged.token, 'K:42')
  assert.deepEqual(merged.occurrence, own)
  // A one-off task: the feed alone.
  assert.equal(replyAttention(attentionFor(feed, 't_1'), null).occurrence, undefined)
  // The feed failed: an occurrence still knows it is one, with no token to send.
  assert.deepEqual(replyAttention(null, own), { available: false, token: null, failed: true, occurrence: own })
  // Neither read can tell what the task is: retry.
  assert.deepEqual(replyAttention(attentionFor({ status: 'ok', tasks: [] }, 't_1'), undefined), { available: false, token: null, failed: true })
  assert.equal(replyAttention(attentionFor(feed, 't_1'), undefined).token, 'K:42')
})

test('an occurrence whose own row is not at that question or review holds the composer back', () => {
  assert.equal(occurrenceHolds('reply', { question: true, review: false }), false)
  assert.equal(occurrenceHolds('review', { question: false, review: true }), false)
  // Paused for a change in Reminders, or asking whether it was checked off: the board footer answers.
  assert.equal(occurrenceHolds('review', { question: false, review: false }), true)
  assert.equal(occurrenceHolds('reply', { question: false, review: false }), true)
  // One-off tasks, or before GET /occurrences answers: the composer as usual.
  assert.equal(occurrenceHolds('reply', undefined), false)
  assert.equal(occurrenceHolds(null, { question: false }), false)
})

test('a recovery receipt reads as an activity line, never as your message', () => {
  const view = taskView(
    resolved({
      state: 'failed',
      question: null,
      comments: [
        { id: 3, author: 'reminders-kanban:recovery-7', body: 'Verified previous attempt effects; do not repeat completed writes', created_at: 30 },
        { id: 4, author: 'reminders-kanban:abc', body: 'my reply', created_at: 40 }
      ]
    })
  )
  const thread = threadOf(view)
  const receipt = thread.find(item => item.at === 30)
  assert.equal(receipt.type, 'activity')
  assert.doesNotMatch(receipt.label, /Verified/)
  assert.equal(thread.find(item => item.at === 40).type, 'you')
})

// Ticket 28 (found by lane D): the bare browser page names no task, so it is not "not found".
test('pageEntry: the bare page is an empty state, a named but unreadable task is not found', () => {
  assert.deepEqual(pageEntry('https://owner.example/reminders'), { kind: 'no_task' })
  assert.deepEqual(pageEntry('https://owner.example/reminders/'), { kind: 'no_task' })
  assert.deepEqual(pageEntry('https://owner.example/proxy/reminders?profile=work'), { kind: 'no_task' })
  assert.equal(pageEntry(`https://owner.example/reminders?owner=${OWNER}`).kind, 'not_found')
  assert.equal(pageEntry(`https://owner.example/reminders?owner=${OWNER}&link=bad%20link`).kind, 'not_found')
  assert.equal(pageEntry('https://owner.example/api/plugins/reminders-kanban/task-links/%ZZ/x').kind, 'not_found')
  const task = pageEntry(`https://owner.example/reminders?owner=${OWNER}&link=${LINK}&profile=work`)
  assert.equal(task.kind, 'task')
  assert.equal(task.dest.link, LINK)
})

test('bindingDest and cardDest: the written link first, else the stored binding, never a copied one', async () => {
  const { bindingDest, cardBinding, cardDest } = await import('../src/lib/task-link.js')
  const binding = { owner_id: OWNER, link_id: 'lnk_1', url: null }
  assert.deepEqual(bindingDest(binding, 'work'), { owner: OWNER, link: 'lnk_1', profile: 'work', occurrence: null, url: null })
  assert.equal(bindingDest({ owner_id: OWNER }, 'default'), null)
  assert.equal(bindingDest({ owner_id: '../x', link_id: 'lnk_1' }, 'default'), null)
  assert.equal(bindingDest(null, 'default'), null)
  const withUrl = bindingDest({ ...binding, url: ' https://mac.example/reminders?owner=o&link=l ' }, 'default')
  assert.equal(withUrl.url, 'https://mac.example/reminders?owner=o&link=l')

  // One-off: the delegation row's binding.
  const oneOff = { source: { id: 'r1', notes: 'Do it' }, agent: { row: { destination: binding } } }
  assert.equal(cardBinding(oneOff), binding)
  assert.equal(cardDest(oneOff, 'default').link, 'lnk_1')
  // Repeating: the occurrence's binding (a successor card has no agent row).
  const successor = { source: { id: 'r2', notes: '' }, occurrence: { role: 'successor', destination: binding } }
  assert.equal(cardDest(successor, 'default').owner, OWNER)
  // A copied link is never this card's task.
  assert.equal(cardBinding({ ...oneOff, linkCopy: { taskId: 't' } }), null)
  // A written link wins over the binding.
  const link = `https://mac.example/reminders?owner=${OWNER}&link=lnk_written&profile=default`
  assert.equal(cardDest({ ...oneOff, source: { id: 'r1', notes: `Do it\n\nOpen in Hermes: ${link}` } }, 'default').link, 'lnk_written')
  assert.equal(cardDest({ source: { id: 'r3', notes: '' } }, 'default'), null)
})

test('a reply Hermes settled by itself is not offered again for the next question', () => {
  const kept = { key: 'k', token: 'old', text: 'Use the blue one' }
  const thread = [{ type: 'you', text: 'Use the blue one' }]
  assert.equal(settledSubmission(kept, 'old', 'Use the blue one', thread), null)
  assert.equal(settledSubmission(kept, null, 'Use the blue one', thread), null)
  assert.deepEqual(settledSubmission(kept, 'new', 'Use the blue one', thread), { clear: true })
  // Never reached the task, or the text was edited since: the draft stays.
  assert.deepEqual(settledSubmission(kept, 'new', 'Use the blue one', []), { clear: false })
  assert.deepEqual(settledSubmission(kept, 'new', 'Use the green one', thread), { clear: false })
  // A name says nothing of a file's bytes: a reply with files is never taken as settled by a
  // copy, even one with the same words and names, and its draft stays. Words alone still are.
  const files = [{ kind: 'file', name: 'plan.md' }]
  const withFiles = { ...kept, files }
  assert.deepEqual(settledSubmission(withFiles, 'new', 'Use the blue one', thread, files), { clear: false })
  assert.deepEqual(settledSubmission(withFiles, 'new', 'Use the blue one', [{ type: 'you', text: 'Use the blue one', attachments: files }], files), { clear: false })
  assert.deepEqual(settledSubmission(withFiles, 'new', 'Use the blue one', [{ type: 'you', text: 'Use the blue one', attachments: files }], []), { clear: false })
  assert.deepEqual(settledSubmission(kept, 'new', 'Use the blue one', thread, files), { clear: false })
  assert.deepEqual(settledSubmission(kept, 'new', 'Use the blue one', [{ type: 'you', text: 'Use the blue one', attachments: files }]), { clear: false })
})

test('an earlier identical reply does not count as the lost one having landed', () => {
  const kept = { key: 'k', token: 'old', text: 'Yes', seen: 1 }
  assert.deepEqual(settledSubmission(kept, 'new', 'Yes', [{ type: 'you', text: 'Yes' }]), { clear: false })
  assert.deepEqual(settledSubmission(kept, 'new', 'Yes', [{ type: 'you', text: 'Yes' }, { type: 'you', text: 'Yes' }]), { clear: true })
})

test('a screen reader hears when Hermes adds to an open thread, never your own words', async () => {
  const { threadArrival } = await import('../src/lib/task-link.js')
  const you = { type: 'you', text: 'go' }
  const did = { type: 'activity', label: 'Thought for 3s' }
  assert.equal(threadArrival(1, [you]), null)
  assert.equal(threadArrival(1, [you, did]), null)
  assert.equal(threadArrival(1, [you, did, { type: 'hermes', kind: 'question', text: 'Which?' }]), 'Hermes asked a question')
  assert.equal(threadArrival(1, [you, { type: 'hermes', kind: 'result', text: 'Done' }, did]), 'Result ready')
  assert.equal(threadArrival(0, [{ type: 'hermes', kind: 'note', text: 'fyi' }]), 'Hermes replied')
  assert.equal(threadArrival(0, [{ type: 'hermes', kind: 'result', text: 'Done' }, you]), null)
})

test('a failed Accept never talks about sending or drafts; a locked Mac is not "access off"', async () => {
  const { submissionOutcome, attentionFor } = await import('../src/lib/task-link.js')
  assert.equal(submissionOutcome({ status: 'attention', reason: 'x' }, 'accept', 't1').message, "Couldn't accept yet. Try again.")
  // Refused for good: the backend's own sentence, and the dialog offers Retry instead of Accept.
  const stale = 'Hermes answered a newer message after this. Retry to update the result.'
  assert.deepEqual(submissionOutcome({ status: 'attention', reason: stale }, 'accept', 't1'), { kind: 'refused', keepDraft: true, reread: true, message: stale })
  assert.doesNotMatch(submissionOutcome({ status: 'conflict' }, 'accept', 't1').message, /draft/)
  assert.match(submissionOutcome({ status: 'conflict' }, 'comment', 't1').message, /draft is kept/)
  const denied = submissionOutcome({ status: 'access_denied' }, 'accept', 't1').message
  assert.match(denied, /Unlock the Mac running Hermes/)
  assert.doesNotMatch(denied, /draft|access is off/)
  // Only setup_required means replies aren't set up; anything else is a read that failed.
  assert.equal(attentionFor({ status: 'attention', reason: 'x' }, 't1').failed, true)
  assert.equal(attentionFor({ status: 'setup_required' }, 't1').failed, false)
  assert.equal(attentionFor(null, 't1').failed, false)
})

test('a stop Hermes could not confirm reads Needs you on the task page, never Stopped (review round 7)', async () => {
  const { liveActivity, stateInfo } = await import('../src/lib/task-link.js')
  assert.deepEqual(stateInfo('needs_reconciliation'), { label: 'Needs you', tone: 'danger' })
  const gaveUp = taskView(resolved({ state: 'needs_reconciliation', question: null, comments: [], attempts: [] }))
  assert.deepEqual(liveActivity(gaveUp), { kind: 'notice', label: "Hermes couldn't confirm it stopped", since: null })
  // In Desktop the board's footer says it beside Stop: not twice.
  assert.equal(liveActivity(gaveUp, { boardFooter: true }), null)
})

test('an attempt reads Stopped only once its stop is verified', () => {
  const lines = progress =>
    threadOf(taskView(resolved({ state: 'needs_reconciliation', question: null, comments: [], attempts: [{ id: 1, outcome: 'archived', started_at: 10, ended_at: 15, stop_progress: progress }] }))).map(item => [item.label, item.meta])
  assert.deepEqual(lines('verified'), [['Stopped', '5s']])
  assert.deepEqual(lines(undefined), [['Stopped', '5s']])
  // Gave up (round 7 evidence: "Stopped 5s" beside "couldn't confirm it stopped"): no stop claimed.
  assert.deepEqual(lines('unverified'), [['Worked for 5s', null]])
  // Still clearing: the live line speaks for it.
  assert.deepEqual(lines('stopping'), [])
})

test('Result ready is heard when the board has the result for review, not when the chat shows a finish', async () => {
  const { arrivalLine } = await import('../src/lib/task-link.js')
  const note = { type: 'hermes', kind: 'note', text: 'Painted.' }
  const you = { type: 'you', text: 'Paint' }
  // The chat poll shows the handback first: a reply, not a result.
  assert.equal(arrivalLine({ scope: 's', count: 1, ready: false }, { scope: 's', count: 2, items: [you, note], ready: false }), 'Hermes replied')
  // The board then offers Accept: now it is heard, once.
  assert.equal(arrivalLine({ scope: 's', count: 2, ready: false }, { scope: 's', count: 2, items: [you, note], ready: true }), 'Result ready')
  assert.equal(arrivalLine({ scope: 's', count: 2, ready: true }, { scope: 's', count: 2, items: [you, note], ready: true }), null)
  // Opening a task already up for review, or another occurrence, says nothing.
  assert.equal(arrivalLine({ scope: null, count: 0, ready: false }, { scope: 's', count: 2, items: [you, note], ready: true }), '')
  assert.equal(arrivalLine({ scope: 's', count: 2, ready: false }, { scope: 't', count: 2, items: [you, note], ready: true }), '')
  // Unknown (null) until the feed answered for the result: nothing is said for it, and a result
  // already up for review when the thread opened stays quiet once it is known.
  assert.equal(arrivalLine({ scope: 's', count: 2, ready: false }, { scope: 's', count: 2, items: [you, note], ready: null }), null)
  assert.equal(arrivalLine({ scope: 's', count: 2, ready: null }, { scope: 's', count: 2, items: [you, note], ready: true }), null)
  // A "Result ready" the screen no longer offers (refused, or unknown again) is taken back.
  assert.equal(arrivalLine({ scope: 's', count: 2, ready: true }, { scope: 's', count: 2, items: [you, note], ready: false }), '')
  assert.equal(arrivalLine({ scope: 's', count: 2, ready: true }, { scope: 's', count: 2, items: [you, note], ready: null }), '')
})

test("a chat answer for another task than the one shown is ignored", async () => {
  const { chatOf } = await import('../src/lib/task-link.js')
  const answer = { status: 'resolved', task_id: 't_new', now: 100, chat: { entries: [], running: false } }
  assert.equal(chatOf(answer, 't_old'), undefined)
  assert.deepEqual(chatOf(answer, 't_new', 101_000), { entries: [], running: false, taskId: 't_new', skew: 1 })
  assert.equal(chatOf({ ...answer, chat: null }, 't_new'), null)
  assert.equal(chatOf({ status: 'unavailable_owner' }, 't_new'), undefined)
})

test('an attempt carries the board prompt it sent', () => {
  const view = taskView({ status: 'resolved', state: 'active', attempts: [{ id: 1, status: 'running', metadata: { submit: { request: 'r1' } }, stop_progress: 'verified' }], comments: [], actions: [] })
  assert.equal(view.attempts[0].request, 'r1')
})

test('fallback task history cannot announce a pending or held result as ready', async () => {
  const { arrivalLine } = await import('../src/lib/task-link.js')
  for (const ready of [null, false]) {
    assert.equal(arrivalLine({ scope: 's', count: 0, ready: false }, { scope: 's', count: 1, items: [{ type: 'hermes', kind: 'result' }], ready }), '')
  }
})

test('all chat actions stay on the selected repeat and keep user input out of the address keys', () => {
  const dest = { owner: 'o', link: 'l', profile: 'my Mac', occurrence: 'old' }
  const base = '/task-links/o/l/chat'
  const query = '?profile=my+Mac&occurrence=new%2F1'
  assert.equal(chatModelPath(dest, 'new/1'), base + '/model' + query)
  assert.equal(blockedPath(dest, 'new/1'), base + '/blocked' + query)
  assert.equal(mentionsPath(dest, 'new/1', 'a&profile=b'), base + '/mentions' + query + '&word=a%26profile%3Db')
  assert.equal(chatCommandsPath(dest, 'new/1', 'x&chat=y'), base + '/commands' + query + '&chat=x%26chat%3Dy')
  assert.equal(chatPath(dest, null), base + '?profile=my+Mac')
  assert.equal(chatPath(dest), base + '?profile=my+Mac&occurrence=old')
})
