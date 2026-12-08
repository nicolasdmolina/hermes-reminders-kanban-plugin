import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createSettingsQueue } from '../src/lib/settings-queue.js'

const base = { status: 'ok', pickup_lists: null, model: null, reasoning: null }

function server(initial = {}) {
  let saved = { ...base, ...initial }
  const waiting = []
  const received = []
  const post = patch =>
    new Promise((resolve, reject) => {
      received.push(patch)
      waiting.push({ patch, resolve, reject })
    })
  const answer = async (fail = false) => {
    while (!waiting.length) await new Promise(r => setTimeout(r, 0))
    const { patch, resolve, reject } = waiting.shift()
    if (fail === 'error') reject(new Error('Request timed out'))
    else if (fail) resolve({ status: 'failed', reason: 'persistence_failed' })
    else resolve((saved = { ...saved, ...patch }))
    await new Promise(r => setTimeout(r, 0))
  }
  return { post, answer, received, saved: () => saved }
}

test('rapid same-field saves reach the server one at a time, in click order', async () => {
  const s = server()
  const q = createSettingsQueue({ post: s.post })
  q.ack(base)
  const a = q.submit({ optimistic: { reasoning: 'low' } })
  const b = q.submit({ optimistic: { reasoning: 'high' } })
  assert.equal(q.view().reasoning, 'high')
  await new Promise(r => setTimeout(r, 0))
  assert.equal(s.received.length, 1)
  await s.answer()
  await s.answer()
  assert.deepEqual(await Promise.all([a, b]), [{ ok: true }, { ok: true }])
  assert.deepEqual(s.received.map(p => p.reasoning), ['low', 'high'])
  assert.equal(s.saved().reasoning, 'high')
  assert.equal(q.view().reasoning, 'high')
})

test('both failing falls back to what the server acknowledged, never an unsaved guess', async () => {
  const s = server()
  const q = createSettingsQueue({ post: s.post })
  q.ack({ ...base, reasoning: 'medium' })
  const a = q.submit({ optimistic: { reasoning: 'low' } })
  const b = q.submit({ optimistic: { reasoning: 'high' } })
  await s.answer(true)
  assert.equal(q.view().reasoning, 'high')
  await s.answer('error')
  assert.ok((await a).problem && (await b).problem)
  assert.equal(q.view().reasoning, 'medium')
})

test('a failure in the middle keeps the choices around it', async () => {
  const s = server()
  const q = createSettingsQueue({ post: s.post })
  q.ack(base)
  q.submit({ optimistic: { pickup_lists: ['a'] } })
  const bad = q.submit({ optimistic: { reasoning: 'max' } })
  const last = q.submit({ optimistic: { pickup_lists: ['a', 'b'] } })
  await s.answer()
  await s.answer(true)
  await s.answer()
  assert.ok((await bad).problem)
  assert.deepEqual(await last, { ok: true })
  assert.deepEqual([q.view().pickup_lists, q.view().reasoning], [['a', 'b'], null])
})

test('a save that looks something up first keeps its place in line', async () => {
  const s = server()
  const q = createSettingsQueue({ post: s.post })
  q.ack({ ...base, reasoning: 'xhigh' })
  let release
  const looked = new Promise(r => (release = r))
  const model = q.submit({ optimistic: { model: { model: 'm', provider: 'p' } }, build: async () => (await looked, { reasoning: null }) })
  const lists = q.submit({ optimistic: { pickup_lists: [] } })
  await new Promise(r => setTimeout(r, 0))
  assert.equal(s.received.length, 0)
  release()
  await s.answer()
  await s.answer()
  await Promise.all([model, lists])
  assert.deepEqual(s.received, [{ model: { model: 'm', provider: 'p' }, reasoning: null }, { pickup_lists: [] }])
  assert.equal(q.view().reasoning, null)
})

test('a read that lands while saves are out keeps their choices on top', async () => {
  const s = server()
  const q = createSettingsQueue({ post: s.post })
  q.ack(base)
  const save = q.submit({ optimistic: { pickup_lists: ['a', 'b', 'c'] } })
  q.ack({ ...base, reasoning: 'low' })
  assert.deepEqual([q.view().pickup_lists, q.view().reasoning], [['a', 'b', 'c'], 'low'])
  assert.equal(q.saving('pickup_lists'), true)
  await s.answer()
  await save
  assert.equal(q.saving('pickup_lists'), false)
})

test('a model save resolves reasoning against what was acknowledged at its turn, not a later click', async () => {
  const s = server({ reasoning: 'high' })
  const q = createSettingsQueue({ post: s.post })
  q.ack({ ...base, reasoning: 'high' })
  const low = { model: 'small', provider: 'p' }
  // The new model offers only low: the saved high is reset with it, unless a later choice covers it.
  const seen = []
  const model = q.submit({
    optimistic: { model: low },
    build: async ({ acked }) => {
      seen.push(acked.reasoning)
      return acked.reasoning === 'high' ? { reasoning: null } : {}
    }
  })
  const later = q.submit({ optimistic: { reasoning: 'low' } }) // clicked before the model's turn
  await s.answer()
  await s.answer(true) // the later reasoning save fails
  assert.deepEqual(await model, { ok: true })
  assert.ok((await later).problem)
  assert.deepEqual(seen, ['high']) // never the later, pending 'low'
  assert.equal(s.saved().reasoning, null) // high was not left saved for a model that lacks it
  assert.equal(q.view().reasoning, null)
})

test('a lookup that cannot say which levels exist leaves reasoning as it was', async () => {
  const s = server({ reasoning: 'high' })
  const q = createSettingsQueue({ post: s.post })
  q.ack({ ...base, reasoning: 'high' })
  const model = q.submit({ optimistic: { model: { model: 'm', provider: 'p' } }, build: async () => ({}) })
  await s.answer()
  await model
  assert.deepEqual(s.received, [{ model: { model: 'm', provider: 'p' } }])
  assert.equal(q.view().reasoning, 'high')
})

test('a read that began before a save was acknowledged never undoes it', async () => {
  const s = server({ reasoning: 'high' })
  const q = createSettingsQueue({ post: s.post })
  q.ack({ ...base, reasoning: 'high' })
  const since = q.mark() // a GET starts, and the server answers it with reasoning high…
  const save = q.submit({ optimistic: { reasoning: 'low' } })
  await s.answer()
  await save
  // …but it lands only now, after low was saved. Another window meanwhile changed the lists.
  q.ack({ ...base, reasoning: 'high', pickup_lists: ['elsewhere'] }, since)
  assert.equal(q.view().reasoning, 'low')
  assert.deepEqual(q.view().pickup_lists, ['elsewhere'])
  // A later model that offers low keeps it: its build sees low, not the stale high.
  let seen
  const model = q.submit({ optimistic: { model: { model: 'm', provider: 'p' } }, build: async ({ acked }) => ((seen = acked.reasoning), {}) })
  await s.answer()
  await model
  assert.equal(seen, 'low')
  assert.equal(s.saved().reasoning, 'low')
})

test('a fresh refresh takes every field, including changes made in another window', () => {
  const q = createSettingsQueue({ post: async () => ({ status: 'ok' }) })
  q.ack({ ...base, reasoning: 'low' })
  q.ack({ ...base, reasoning: 'max', model: { model: 'x', provider: 'p' } }, q.mark())
  assert.deepEqual([q.view().reasoning, q.view().model.model], ['max', 'x'])
})

test('a refresh begun while saves are queued keeps every later saved field', async () => {
  const s = server()
  const q = createSettingsQueue({ post: s.post })
  q.ack(base)
  const first = q.submit({ optimistic: { pickup_lists: ['a'] } })
  const since = q.mark() // the refresh starts with saves still out
  const second = q.submit({ optimistic: { reasoning: 'high' } })
  await s.answer()
  await s.answer()
  await Promise.all([first, second])
  q.ack({ ...base, model: { model: 'other', provider: 'p' } }, since) // read from before both landed
  assert.deepEqual([q.view().pickup_lists, q.view().reasoning, q.view().model.model], [['a'], 'high', 'other'])
})
