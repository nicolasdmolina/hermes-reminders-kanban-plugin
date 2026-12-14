import assert from 'node:assert/strict'
import test from 'node:test'

import { carryDraft, CHAT_DELETED, CHAT_MOVED, CHAT_NONE, CHAT_UNREACHABLE, openDecision, openTaskChat, sessionOptions } from '../src/lib/open-chat.js'

const URL_ = 'https://mac.example/reminders?owner=o&link=l&profile=default'
const chatAnswer = (session = 'chat-1', taskId = 't1') => ({ status: 'resolved', task_id: taskId, chat: { session, running: false, queued: 0, entries: [] } })

// One click through the whole flow, with every host call recorded.
function click({ response, reject, openSession = async () => {}, navigateDuringOpen = false, ...rest } = {}) {
  const calls = { read: 0, opened: [], external: [], closed: 0 }
  let listener = null
  const flow = openTaskChat({
    read: async () => {
      calls.read++
      if (reject) throw reject
      return response
    },
    openSession:
      openSession &&
      (async (id, options) => {
        calls.opened.push([id, options])
        if (navigateDuringOpen) listener?.()
        return openSession(id, options)
      }),
    openExternal: url => calls.external.push(url),
    onClose: () => calls.closed++,
    onNavigate: next => {
      listener = next
      return () => (listener = null)
    },
    isSuperseded: error => error?.name === 'SupersededError',
    taskId: 't1',
    url: URL_,
    shown: null,
    connection: 'local',
    profile: 'default',
    ...rest
  })
  return flow.then(notice => ({ notice, calls }))
}

test("own chat: opens the task's chat in the app with its profile, then closes the popup", async () => {
  const { notice, calls } = await click({ response: chatAnswer('chat-9') })
  assert.equal(notice, null)
  assert.equal(calls.opened.length, 1)
  const [id, options] = calls.opened[0]
  assert.equal(id, 'chat-9')
  assert.equal(options.profile, 'default')
  assert.equal(options.route, undefined)
  assert.equal(options.awaitHydration, true)
  assert.deepEqual(calls.external, [], 'never the web page')
  assert.equal(calls.closed, 1)
})

test('the popup closes as soon as the app goes to the chat, before the transcript loads', async () => {
  let release
  const pending = new Promise(resolve => (release = resolve))
  const run = click({ response: chatAnswer(), navigateDuringOpen: true, openSession: () => pending })
  await new Promise(resolve => setImmediate(resolve))
  release()
  const { notice, calls } = await run
  assert.equal(notice, null)
  assert.equal(calls.closed, 1, 'closed once, not again when the open lands')
})

test("another Mac's task opens on that Mac's connection", async () => {
  const { calls } = await click({ response: chatAnswer(), connection: 'mac-mini', profile: 'work' })
  const [, options] = calls.opened[0]
  assert.deepEqual(options.route, { connectionId: 'mac-mini', mode: 'remote', profile: 'work', targetProfile: 'work' })
  assert.equal(options.profile, 'work')
  assert.deepEqual(sessionOptions('local', 'default').route, undefined)
})

test('a task from before chats says so in the app and never opens the browser', async () => {
  const old = { status: 'resolved', task_id: 't1', chat: null }
  for (const url of [URL_, null]) {
    const { notice, calls } = await click({ response: old, shown: 'occ-2', url })
    assert.equal(notice, CHAT_NONE)
    assert.deepEqual(calls.opened, [])
    assert.deepEqual(calls.external, [], 'no browser')
    assert.equal(calls.closed, 0, 'the popup stays to show why')
  }
})

test("a Desktop without openSession keeps the web page, at the occurrence on screen; 'Only on this Mac' then has nothing to open", async () => {
  let { calls } = await click({ response: chatAnswer(), openSession: null })
  assert.deepEqual(calls.external, [URL_])
  ;({ calls } = await click({ response: { status: 'resolved', task_id: 't1', chat: null }, openSession: null, shown: 'occ-2' }))
  assert.deepEqual(calls.external, [`${URL_}&occurrence=occ-2`])
  ;({ calls } = await click({ response: chatAnswer(), openSession: null, url: null }))
  assert.deepEqual(calls.external, [])
})

test("'Only on this Mac' with a chat opens the chat: there is no web page to fall back to", async () => {
  const { calls } = await click({ response: chatAnswer('chat-3'), url: null })
  assert.equal(calls.opened[0][0], 'chat-3')
})

test("a repeating reminder opens the chat of the occurrence on screen, never another task's", async () => {
  // The read asked for the occurrence on screen; its answer names that occurrence's task.
  const { calls } = await click({ response: chatAnswer('chat-occ', 't2'), taskId: 't2', shown: 'occ-1' })
  assert.equal(calls.opened[0][0], 'chat-occ')
  // An answer for another task than the one shown (the next occurrence, between reads) does nothing.
  const other = await click({ response: chatAnswer('chat-next', 't3'), taskId: 't2' })
  assert.equal(other.notice, null)
  assert.deepEqual(other.calls.opened, [])
  assert.deepEqual(other.calls.external, [])
  assert.equal(other.calls.closed, 0)
})

test('a deleted chat says so and keeps the popup open, never falling back to the browser', async () => {
  const { notice, calls } = await click({ response: { status: 'resolved', task_id: 't1', chat: null, missing: true } })
  assert.equal(notice, CHAT_DELETED)
  assert.deepEqual(calls.opened, [])
  assert.deepEqual(calls.external, [])
  assert.equal(calls.closed, 0)
})

test("Hermes not answering, or the open failing before the app moved: a notice, popup open", async () => {
  for (const setup of [
    { reject: new Error('502: Bad Gateway') },
    { response: { status: 'unavailable_owner' } },
    { response: chatAnswer(), openSession: async () => { throw new Error('Hermes gateway unavailable') } }
  ]) {
    const { notice, calls } = await click(setup)
    assert.equal(notice, CHAT_UNREACHABLE)
    assert.deepEqual(calls.external, [], 'no silent browser fallback')
    assert.equal(calls.closed, 0)
  }
})

test("a failure after the app went to the chat is Desktop's to show; a superseded open says nothing", async () => {
  let { notice, calls } = await click({
    response: chatAnswer(),
    navigateDuringOpen: true,
    openSession: async () => { throw new Error("Timed out loading default's session history.") }
  })
  assert.equal(notice, null)
  assert.equal(calls.closed, 1)
  ;({ notice, calls } = await click({ response: chatAnswer(), openSession: async () => { throw new Error('Session open was superseded by a newer selection.') } }))
  assert.equal(notice, null)
  assert.equal(calls.closed, 0)
  const superseded = Object.assign(new Error('superseded'), { name: 'SupersededError' })
  ;({ notice } = await click({ reject: superseded }))
  assert.equal(notice, null)
})

test('openDecision: the table', () => {
  assert.deepEqual(openDecision(chatAnswer('c'), { taskId: 't1', url: URL_ }), { kind: 'chat', session: 'c' })
  assert.deepEqual(openDecision({ status: 'resolved', task_id: 't1', chat: null }, { url: URL_ }), { kind: 'notice', text: CHAT_NONE })
  assert.deepEqual(openDecision({ status: 'resolved', task_id: 't1', chat: null }, { url: URL_, canOpenSession: false }), { kind: 'page', url: URL_ })
  assert.equal(openDecision({ status: 'resolved', task_id: 't1', chat: null }, { canOpenSession: false }), null)
  assert.deepEqual(openDecision({ status: 'resolved', task_id: 't1', chat: null, missing: true }, { url: URL_ }), { kind: 'notice', text: CHAT_DELETED })
  assert.deepEqual(openDecision({ status: 'not_found' }, { url: URL_ }), { kind: 'notice', text: CHAT_UNREACHABLE })
})

// A slash command that runs only in Hermes (ticket 08): Open in Hermes leaves it in the chat's box.
function composerWith(draft, { set = true, fails = false } = {}) {
  const calls = []
  return {
    calls,
    getDraft: async session => {
      calls.push(['get', session])
      if (fails) throw new Error('bus down')
      return draft
    },
    setDraft: async (session, text) => {
      calls.push(['set', session, text])
      return set
    }
  }
}

test("a command for Hermes lands in the chat's own box once it opens, never over words there", async () => {
  const composer = composerWith(null)
  const order = []
  const { notice, calls } = await click({ response: chatAnswer('chat-9'), draft: '/new', composer, openSession: async () => order.push('opened') })
  assert.equal(notice, null)
  assert.deepEqual(order, ['opened'])
  assert.deepEqual(composer.calls, [['get', 'chat-9'], ['set', 'chat-9', '/new']], 'after the open, on that chat only')
  assert.equal(calls.closed, 1)

  assert.equal(await carryDraft(composerWith('  '), 'chat-9', '/new'), true, 'blank counts as empty')
  const typed = composerWith('half a thought')
  assert.equal(await carryDraft(typed, 'chat-9', '/new'), false)
  assert.deepEqual(typed.calls, [['get', 'chat-9']], 'words typed there stay')
  assert.equal(await carryDraft(composerWith('/new '), 'chat-9', '/new'), true, 'already there')
  assert.equal(await carryDraft(composerWith(null, { set: false }), 'chat-9', '/new'), false, 'no box answered')
  assert.equal(await carryDraft(composerWith(null, { fails: true }), 'chat-9', '/new'), false)

  // No draft, or no composer surface on this Hermes: the open is as before.
  const plain = composerWith(null)
  await click({ response: chatAnswer('chat-9'), composer: plain })
  assert.deepEqual(plain.calls, [])
  const { notice: without } = await click({ response: chatAnswer('chat-9'), draft: '/new', composer: null })
  assert.equal(without, null)
})

test('a command handed off for one chat never opens a chat that replaced it under the task (S2)', async () => {
  const moved = { status: 'resolved', task_id: 't1', chat: { session: 'chat-2', conversation: 'chat-2', running: false, queued: 0, entries: [] } }
  const composer = composerWith(null)
  const { notice, calls } = await click({ response: moved, draft: '/branch first', expect: 'chat-1', composer })
  assert.equal(notice, CHAT_MOVED)
  assert.deepEqual(calls.opened, [], 'nothing opens')
  assert.deepEqual(composer.calls, [], 'no box gets the command')
  assert.equal(calls.closed, 0, 'the popup stays open with the command in its box')

  // Compression keeps the conversation: its newest segment opens, with the command.
  const compressed = { status: 'resolved', task_id: 't1', chat: { session: 'chat-1b', conversation: 'chat-1', running: false, queued: 0, entries: [] } }
  const kept = composerWith(null)
  const { notice: fine, calls: opened } = await click({ response: compressed, draft: '/branch first', expect: 'chat-1', composer: kept })
  assert.equal(fine, null)
  assert.deepEqual(opened.opened.map(([id]) => id), ['chat-1b'])
  assert.deepEqual(kept.calls.at(-1), ['set', 'chat-1b', '/branch first'])
  assert.deepEqual(openDecision(moved, { taskId: 't1', expect: 'chat-1' }), { kind: 'notice', text: CHAT_MOVED })
  assert.deepEqual(openDecision(moved, { taskId: 't1' }), { kind: 'chat', session: 'chat-2' }, 'the plain button opens whatever chat the task has')
})
