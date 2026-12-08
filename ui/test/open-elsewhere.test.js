import assert from 'node:assert/strict'
import test from 'node:test'

import { arrival, pickConnection } from '../src/lib/open-elsewhere.js'

const LOCAL = { id: 'local', label: 'This device', kind: 'local' }
const MINI = { id: 'mac-mini', label: 'Mac Mini', kind: 'ssh', host: 'mini' }
const BOOK = { id: 'book', label: 'MacBook', kind: 'ssh', host: 'macbook-pro-155' }

test('the only other connection is the one to switch to', () => {
  assert.equal(pickConnection({ connections: [LOCAL, MINI], active: 'local', mac: 'Nicolass-Mac-mini', owner: 'o' }), 'mac-mini')
  // On the Mini, the MacBook's task opens on "This device" when that is the MacBook.
  assert.equal(pickConnection({ connections: [LOCAL, MINI], active: 'mac-mini', mac: 'macbook-pro-155', owner: 'o' }), 'local')
})

test('with several, the one named like the Mac wins; otherwise the browser', () => {
  const connections = [LOCAL, MINI, BOOK]
  assert.equal(pickConnection({ connections, active: 'local', mac: 'macbook-pro-155.local', owner: 'o' }), 'book')
  assert.equal(pickConnection({ connections, active: 'local', mac: 'Mac Mini', owner: 'o' }), 'mac-mini')
  assert.equal(pickConnection({ connections, active: 'local', mac: 'Studio', owner: 'o' }), null)
})

test('a connection confirmed before for that owner comes first, while it still exists', () => {
  const connections = [LOCAL, MINI, BOOK]
  assert.equal(pickConnection({ connections, active: 'local', mac: 'Studio', owner: 'o', remembered: { o: 'book' } }), 'book')
  assert.equal(pickConnection({ connections, active: 'local', mac: 'Studio', owner: 'o', remembered: { o: 'gone' } }), null)
  // Never the connection the app is already on.
  assert.equal(pickConnection({ connections: [LOCAL], active: 'local', mac: 'x', owner: 'o', remembered: { o: 'local' } }), null)
})

test('no connections (phone, or an old Desktop) means the browser', () => {
  assert.equal(pickConnection({ connections: [], active: 'local', mac: 'x', owner: 'o' }), null)
  assert.equal(pickConnection({ connections: undefined, active: 'local', mac: 'x', owner: 'o' }), null)
})

const O = '00000000-0000-4000-8000-00000000000a'
const L = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const linked = (id, claim) => ({ id, claim, source: { notes: `Open in Hermes: https://b.tail.ts.net/reminders?owner=${O}&link=${L}&profile=default` } })

test('the board waits until it is on the target and has read its cards', () => {
  const request = { owner: O, link: L, profile: 'default', connectionId: 'book', at: 100 }
  assert.equal(arrival(null, 'book', [], 200), 'wait')
  assert.equal(arrival(request, 'local', [linked('c', 'lost')], 200), 'wait')
  assert.equal(arrival(request, 'book', null, 200), 'wait')
})

test('the task opens where that Hermes has it, and nowhere that only sees another Mac’s claim', () => {
  const request = { owner: O, link: L, profile: 'default', connectionId: 'book', at: 100 }
  assert.deepEqual(arrival(request, 'book', [{ id: 'x', source: { notes: '' } }, linked('c', 'mine')], 200), { card: linked('c', 'mine') })
  assert.deepEqual(arrival(request, 'book', [linked('c', 'lost')], 200), { card: linked('c', 'lost') })
  assert.equal(arrival(request, 'book', [linked('c', 'foreign')], 200), 'wrong')
  assert.equal(arrival(request, 'book', [], 200), 'wrong')
  assert.equal(arrival(request, 'book', [{ ...linked('c', 'lost'), linkCopy: { status: 'stopped' } }], 200), 'wrong')
})

test('a board read from before the switch can open the task but never sends it to the browser', () => {
  const request = { owner: O, link: L, profile: 'default', connectionId: 'book', at: 100 }
  // The MacBook bug: a cached board from earlier said "not here" in under a second.
  assert.equal(arrival(request, 'book', [], 50), 'wait')
  assert.equal(arrival(request, 'book', [linked('c', 'foreign')], 50), 'wait')
  assert.equal(arrival(request, 'book', [], undefined), 'wait')
  assert.deepEqual(arrival(request, 'book', [linked('c', 'mine')], 50), { card: linked('c', 'mine') })
})
