import assert from 'node:assert/strict'
import test from 'node:test'

import { toastKeeper } from '../src/lib/toasts.js'

const flush = () => new Promise(resolve => setImmediate(resolve))

/** A fake host and screen: toasts on screen by id, one interval at a time, ticked by hand. */
function screen() {
  const state = { dialog: false, visible: null, feed: { tasks: [] }, shown: new Map(), intervals: new Map(), next: 1, away: false, native: [] }
  const notify = input => {
    const id = input.id ?? `t${state.next++}`
    if (input.durationMs === 1) state.shown.delete(id)
    else state.shown.set(id, input.title)
    return id
  }
  const timers = {
    every: fn => {
      const handle = state.next++
      state.intervals.set(handle, fn)
      return handle
    },
    stopEvery: handle => state.intervals.delete(handle),
    later: () => {}
  }
  const keeper = toastKeeper({ notify, open: () => {}, dialogOpen: () => state.dialog, visible: () => state.visible, feed: () => state.feed, away: () => state.away, native: note => state.native.push(note.title), timers })
  const tick = async () => {
    for (const fn of [...state.intervals.values()]) fn()
    await flush()
  }
  return { state, keeper, tick, titles: () => [...state.shown.values()] }
}

const card = id => ({ card: { id, source: { id: `rem-${id}` } }, dest: null })
const note = id => ({ title: `Result ready · ${id}`, body: '', taskId: `t_${id}`, count: 1 })
const task = (id, action = 'review') => ({ task_id: `t_${id}`, guard: { source_id: `rem-${id}` }, required_action: action })

test('a toast up on the board is retired when its own task’s dialog opens, and not shown again', async () => {
  const s = screen()
  s.state.feed = { tasks: [task('a')] }
  s.keeper.offer(note('a'))
  await flush()
  assert.deepEqual(s.titles(), ['Result ready · a'])
  s.state.dialog = true
  s.state.visible = card('a')
  await s.tick()
  assert.deepEqual(s.titles(), [])
  s.state.dialog = false
  s.state.visible = null
  await s.tick()
  assert.deepEqual(s.titles(), [])
})

test('another task’s toast waits while a dialog is open, then shows if still needed (Sol S1: and keeps being watched)', async () => {
  const s = screen()
  s.state.feed = { tasks: [task('a'), task('b')] }
  s.state.dialog = true
  s.state.visible = card('a')
  s.keeper.offer(note('b'))
  await flush()
  assert.deepEqual(s.titles(), [])
  s.state.dialog = false
  s.state.visible = null
  await s.tick()
  assert.deepEqual(s.titles(), ['Result ready · b'])
  // A dialog opens again while the released toast is up: it must be retired, not left over it.
  s.state.dialog = true
  s.state.visible = card('c')
  await s.tick()
  assert.deepEqual(s.titles(), [])
})

test('a newer toast for the same task takes the old one’s place, up or waiting (Sol round 3, T11)', async () => {
  const s = screen()
  s.state.feed = { tasks: [task('a'), task('b', 'retry')] }
  const held = id => ({ ...note(id), title: `Needs a retry · ${id}` })
  s.keeper.offer(note('a'))
  s.keeper.offer(note('b'))
  await flush()
  assert.deepEqual(s.titles(), ['Result ready · a', 'Result ready · b'])
  // b's result is held now: its "Result ready" goes, a's stays.
  s.keeper.offer(held('b'))
  await flush()
  assert.deepEqual(s.titles(), ['Result ready · a', 'Needs a retry · b'])
  // The same while it waits for another task's dialog to close: only the newest is shown after.
  const w = screen()
  w.state.feed = { tasks: [task('a'), task('b', 'retry')] }
  w.state.dialog = true
  w.state.visible = card('a')
  w.keeper.offer(note('b'))
  w.keeper.offer(held('b'))
  await flush()
  assert.deepEqual(w.titles(), [])
  w.state.dialog = false
  w.state.visible = null
  await w.tick()
  assert.deepEqual(w.titles(), ['Needs a retry · b'])
})

test('a toast for several tasks takes the place of each one’s older toast, and a later word about one of them leaves it up (Sol round 4, T18)', async () => {
  const held = id => ({ ...note(id), title: `Needs a retry · ${id}` })
  const both = { title: '2 tasks need you', body: 'a, c', taskId: 't_a', taskIds: ['t_a', 't_c'], count: 2 }
  const s = screen()
  s.state.feed = { tasks: [task('a', 'retry'), task('b'), task('c')] }
  s.keeper.offer(note('a'))
  s.keeper.offer(note('b'))
  await flush()
  // a's result is held now and c's result is new, in one read: a's "Result ready" goes, b's stays.
  s.keeper.offer(both)
  await flush()
  assert.deepEqual(s.titles(), ['Result ready · b', '2 tasks need you'])
  // A later word about a alone does not take down the toast that also tells of c.
  s.keeper.offer(held('a'))
  await flush()
  assert.deepEqual(s.titles(), ['Result ready · b', '2 tasks need you', 'Needs a retry · a'])
  // The same while they wait for another task's dialog to close.
  const w = screen()
  w.state.feed = { tasks: [task('a', 'retry'), task('c'), task('d')] }
  w.state.dialog = true
  w.state.visible = card('d')
  w.keeper.offer(note('a'))
  w.keeper.offer(both)
  await flush()
  w.state.dialog = false
  w.state.visible = null
  await w.tick()
  assert.deepEqual(w.titles(), ['2 tasks need you'])
})

test('a waiting toast whose task’s dialog opens meanwhile is dropped for good (Sol S2)', async () => {
  const s = screen()
  s.state.feed = { tasks: [task('a'), task('b')] }
  s.state.dialog = true
  s.state.visible = card('a')
  s.keeper.offer(note('b'))
  await flush()
  s.state.visible = card('b')
  await s.tick()
  s.state.dialog = false
  s.state.visible = null
  await s.tick()
  assert.deepEqual(s.titles(), [])
})

test('a waiting toast is not shown if its task no longer needs you, and the watcher stops', async () => {
  const s = screen()
  s.state.feed = { tasks: [task('b')] }
  s.state.dialog = true
  s.keeper.offer(note('b'))
  s.state.feed = { tasks: [task('b', null)] }
  s.state.dialog = false
  await s.tick()
  assert.deepEqual(s.titles(), [])
  assert.equal(s.state.intervals.size, 0)
})

test('a waiting "Needs a retry" toast is shown only while that same result is still held (Sol round 4, T19)', async () => {
  const held = { ...note('a'), title: 'Needs a retry · a', held: 'oa:5' }
  const holding = { ...task('a', 'retry'), accept_refused: { kind: 'retry' }, attention: { token: 'oa:5' } }
  const after = async now => {
    const s = screen()
    s.state.feed = { tasks: [holding, task('b')] }
    s.state.dialog = true
    s.state.visible = card('b')
    s.keeper.offer(held)
    await flush()
    s.state.feed = { tasks: [now, task('b')] }
    s.state.dialog = false
    s.state.visible = null
    await s.tick()
    return s.titles()
  }
  assert.deepEqual(await after(holding), ['Needs a retry · a'])
  // Retried from another window and the new attempt failed: a needs you, but not for this.
  assert.deepEqual(await after({ ...task('a', 'retry'), attention: null }), [])
  // Retried and the new result is held too: that one is announced by its own event.
  assert.deepEqual(await after({ ...holding, attention: { token: 'oa:9' } }), [])
})

test('a notification sent to the system while Hermes is away still takes the older toast’s place (Sol round 5, T23)', async () => {
  const held = { ...note('a'), title: 'Needs a retry · a', held: 'oa:5' }
  const s = screen()
  s.state.feed = { tasks: [task('a'), task('b')] }
  s.state.dialog = true
  s.state.visible = card('b')
  s.keeper.offer(note('a'))
  await flush()
  // Hermes loses focus, then a's result becomes held: the system says so, not a toast.
  s.state.away = true
  s.state.feed = { tasks: [{ ...task('a', 'retry'), accept_refused: { kind: 'retry' }, attention: { token: 'oa:5' } }, task('b')] }
  s.keeper.offer(held)
  await flush()
  assert.deepEqual(s.state.native, ['Needs a retry · a'])
  // Back in Hermes, b's dialog closes: the old "Result ready" is not waiting any more.
  s.state.away = false
  s.state.dialog = false
  s.state.visible = null
  await s.tick()
  assert.deepEqual(s.titles(), [])
  // One already up goes the same way.
  const u = screen()
  u.state.feed = { tasks: [task('a')] }
  u.keeper.offer(note('a'))
  await flush()
  assert.deepEqual(u.titles(), ['Result ready · a'])
  u.state.away = true
  u.keeper.offer(held)
  await flush()
  assert.deepEqual([u.titles(), u.state.native], [[], ['Needs a retry · a']])
})

test('with the real timers it is given by default, an open dialog retires its own task’s toast', async () => {
  const shown = new Map()
  let dialog = false
  let visible = null
  const notify = input => {
    const id = input.id ?? 'x1'
    if (input.durationMs === 1) shown.delete(id)
    else shown.set(id, input.title)
    return id
  }
  const keeper = toastKeeper({ notify, open: () => {}, dialogOpen: () => dialog, visible: () => visible, feed: () => ({ tasks: [task('a')] }), ms: { toast: 200, watch: 5 } })
  keeper.offer(note('a'))
  await flush()
  assert.equal(shown.size, 1)
  dialog = true
  visible = card('a')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(shown.size, 0)
  keeper.stop()
})
