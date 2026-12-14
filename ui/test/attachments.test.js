// Files and pictures that go with a message from the task popup (ticket 07): the limits, the
// names, what the box and its outbox keep, what a row lists, and the keys with files in the box.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { attachmentBytes } from '../src/lib/attachment-bytes.js'
import { admit, attachmentName, heldIds, listed, pictureOf, restoredFiles, rowOrder, textual, unnamed } from '../src/lib/attachments.js'
import { keptSay, queueRows, restoredDraftFiles, restoredOutbox } from '../src/lib/chat-queue.js'
import { keyAction } from '../src/lib/composer-keys.js'

const MB = 1024 * 1024
const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]

test('a picture is known by its first bytes, never by its name or type', () => {
  assert.deepEqual(pictureOf(new Uint8Array(png)), { ext: 'png', type: 'image/png' })
  assert.deepEqual(pictureOf([0xff, 0xd8, 0xff, 0xe0]), { ext: 'jpg', type: 'image/jpeg' })
  assert.deepEqual(pictureOf([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]), { ext: 'gif', type: 'image/gif' })
  assert.deepEqual(pictureOf([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]), { ext: 'webp', type: 'image/webp' })
  assert.equal(pictureOf([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x41, 0x56, 0x45]), null, 'a WAV is a file')
  assert.equal(pictureOf(new TextEncoder().encode('<svg xmlns=')), null, 'an SVG is a file')
  assert.equal(pictureOf([]), null)
})

test('a name loses its slashes and control characters, keeps its extension when cut', () => {
  assert.equal(attachmentName('notes.txt'), 'notes.txt')
  assert.equal(attachmentName('../etc/passwd'), '..-etc-passwd')
  assert.equal(attachmentName('a\\b\u0000c.md'), 'a-b-c.md')
  assert.equal(attachmentName('', { ext: 'png' }), 'Pasted image.png')
  assert.equal(attachmentName('..', null), 'File')
  const long = attachmentName(`${'x'.repeat(400)}.pdf`)
  assert.equal(long.length, 255)
  assert.ok(long.endsWith('.pdf'))
})

test('the box takes up to 10 files, none empty or over 25 MB, 50 MB in all', () => {
  const file = (name, size) => ({ name, size })
  assert.deepEqual(admit([], [file('a', 1), file('b', 2)]), { take: [0, 1], refusal: null })
  const ten = Array.from({ length: 10 }, (_, at) => ({ id: String(at), size: 1 }))
  assert.deepEqual(admit(ten, [file('eleventh.txt', 1)]), { take: [], refusal: 'Up to 10 files can go with one message.' })
  assert.deepEqual(admit([], [file('empty.txt', 0), file('ok.txt', 3)]), { take: [1], refusal: 'empty.txt is empty.' })
  assert.deepEqual(admit([], [file('huge.mov', 26 * MB)]), { take: [], refusal: 'huge.mov is over 25 MB.' })
  assert.deepEqual(admit([{ id: 'a', size: 24 * MB }, { id: 'b', size: 24 * MB }], [file('c.bin', 3 * MB), file('d.txt', 1)]), {
    take: [1],
    refusal: 'One message can carry up to 50 MB.'
  })
})

test('descriptors kept from before come back only well formed, and a row lists files first', () => {
  const kept = [
    { id: 'a', kind: 'image', name: 'shot.png', size: 10, type: 'image/png', extra: 'dropped' },
    { id: 'b', kind: 'file', name: 'notes.txt', size: '3' },
    { id: 'c', kind: 'folder', name: 'x' },
    { kind: 'file', name: 'no id' },
    null
  ]
  const back = restoredFiles(kept)
  assert.deepEqual(back, [
    { id: 'a', kind: 'image', name: 'shot.png', size: 10, type: 'image/png' },
    { id: 'b', kind: 'file', name: 'notes.txt', size: 3, type: '' }
  ])
  assert.deepEqual(restoredFiles('nope'), [])
  assert.deepEqual(listed(rowOrder(back)), [
    { kind: 'file', name: 'notes.txt' },
    { kind: 'image', name: 'shot.png' }
  ])
  assert.deepEqual([...heldIds(back, [{ key: 'k', files: [{ id: 'z' }] }, { key: 'j' }])], ['a', 'b', 'z'])
  assert.equal(textual({ kind: 'file', name: 'a.md', type: '' }), true)
  assert.equal(textual({ kind: 'file', name: 'a.bin', type: 'application/json' }), true)
  assert.equal(textual({ kind: 'file', name: 'a.pdf', type: 'application/pdf' }), false)
})

test('bytes a popup lets go of stay while a kept draft, save or another popup still names them', () => {
  const draft = { text: '', taskId: 't_1', rows: [], files: [{ id: 'in-draft', kind: 'file', name: 'a.txt', size: 1, type: '' }] }
  const save = { taskId: 't_1', id: 'm1', key: 'k', text: 'old', said: 'new', was: { text: 'mine', files: [{ id: 'in-save', kind: 'file', name: 'b.txt', size: 1, type: '' }] }, out: true }
  const hold = ['in-other-popup']
  assert.deepEqual(unnamed(['in-draft', 'in-save', 'in-other-popup', 'let-go'], [draft, save, hold, null]), ['let-go'])
  assert.deepEqual(unnamed(['let-go'], []), ['let-go'])
})

const notes = { id: 'f1', kind: 'file', name: 'notes.txt', size: 3, type: 'text/plain' }
const shot = { id: 'f2', kind: 'image', name: 'shot.png', size: 9, type: 'image/png' }

test('a send with files lists what went with it, its own until Hermes answers, then Hermes’ own', () => {
  const sending = queueRows([], [{ key: 'k', text: '', files: [shot, notes], phase: 'sending' }])
  assert.deepEqual(sending, [{ key: 'k', id: null, text: '', phase: 'sending', can: [], attachments: [{ kind: 'file', name: 'notes.txt' }, { kind: 'image', name: 'shot.png' }] }])
  const lost = queueRows([], [{ key: 'k', text: 'look', files: [notes], phase: 'not_confirmed' }])
  assert.deepEqual(lost[0].can, ['retry', 'remove'])
  assert.deepEqual(lost[0].attachments, [{ kind: 'file', name: 'notes.txt' }])
  const message = { id: 'a1', key: 'k', text: '', state: 'queued', can: ['remove'], attachments: [{ kind: 'file', name: 'notes.txt' }, { kind: 'image' }] }
  const sent = queueRows([message], [{ key: 'k', text: '', files: [notes, shot], phase: 'sent', message, answered: 1 }])
  assert.deepEqual(sent, [{ key: 'k', id: 'a1', text: '', phase: 'queued', can: ['remove'], attachments: [{ kind: 'file', name: 'notes.txt' }, { kind: 'image' }] }])
  const gone = queueRows([], [{ key: 'k', text: '', files: [notes], phase: 'not_sent', reason: 'files_gone' }])
  assert.equal(gone[0].note, 'Its files are gone. Remove it and add them again.')
  const refused = queueRows([], [{ key: 'k', text: '', files: [notes], phase: 'not_sent', reason: 'invalid' }])
  assert.equal(refused[0].note, "Hermes couldn't take a file in it.")
})

test('the box keeps its files with the draft and its sends, for its own task only', () => {
  const saved = keptSay({ text: '', taskId: 't_1', rows: [{ key: 'k', text: 'hi', files: [notes], phase: 'sending' }], files: [shot] })
  assert.deepEqual(saved.files, [shot])
  assert.deepEqual(keptSay({ text: '', taskId: 't_1', rows: [], files: [notes] }), { text: '', taskId: 't_1', rows: [], files: [notes] })
  assert.equal(keptSay({ text: '', taskId: 't_1', rows: [] }), null)
  assert.deepEqual(restoredDraftFiles(saved, 't_1'), [shot])
  assert.deepEqual(restoredDraftFiles(saved, 't_2'), [], 'another task never gets them')
  const back = restoredOutbox(JSON.parse(JSON.stringify(saved)), 't_1')
  assert.deepEqual(back, [{ key: 'k', text: 'hi', files: [notes], phase: 'not_confirmed' }], 'same key, same files: Retry posts them again')
  assert.deepEqual(restoredOutbox(saved, 't_2'), [])
})

test('Enter sends a box with files and no words; Up never replaces it', () => {
  const enter = { key: 'Enter' }
  assert.deepEqual(keyAction(enter, { mode: 'working', text: '', attached: true }), { do: 'submit' })
  assert.deepEqual(keyAction(enter, { mode: 'working', text: '' }), { do: 'nothing' })
  assert.deepEqual(keyAction(enter, { mode: 'editing', text: '', attached: true, editing: { id: 'a' } }), { do: 'nothing' }, 'an edit is words only')
  const rows = [{ id: 'a', text: 'waits', can: ['edit', 'remove'] }]
  assert.equal(keyAction({ key: 'ArrowUp' }, { mode: 'working', text: '', rows, attached: true }), null)
  assert.deepEqual(keyAction({ key: 'ArrowUp' }, { mode: 'working', text: '', rows }), { do: 'edit', row: rows[0] })
})

test('the bytes wait under their id until dropped one by one, and live in memory where IndexedDB is refused', async () => {
  const refused = { open: () => { throw new Error('denied') } }
  for (const store of [attachmentBytes({ indexedDB: null }), attachmentBytes({ indexedDB: refused })]) {
    await store.put('a', 'A')
    await store.put('b', 'B')
    assert.equal(await store.get('a'), 'A')
    assert.equal(store.sweep, undefined, 'nothing clears bytes by box: another popup may be adding them')
    await store.drop(['a'])
    assert.equal(await store.get('a'), null)
    assert.equal(await store.get('b'), 'B', 'only the ids named go')
    await store.drop(['b'])
    assert.equal(await store.get('b'), null)
  }
})
