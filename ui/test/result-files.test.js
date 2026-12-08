import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  badgeOf,
  extensionOf,
  filesHere,
  formatSize,
  IMAGE_LIMIT,
  previewable,
  previewBody,
  previewFailure,
  previewKind,
  previewPath,
  resultFileRows,
  TEXT_LIMIT
} from '../src/lib/result-files.js'

const result = (files, extra = {}) => ({ kind: 'result', run_id: 7, token: 'k:3', files, files_mac: 'Studio Mac', ...extra })
const file = (index, name, size, more = {}) => ({ index, name, size, available: true, path: `/Users/n/out/${name}`, ...more })

test('previews plain text, Markdown and common images; everything else offers Open only', () => {
  assert.equal(previewKind('notes.md'), 'markdown')
  assert.equal(previewKind('README.markdown'), 'markdown')
  assert.equal(previewKind('totals.CSV'), 'text')
  assert.equal(previewKind('run.log'), 'text')
  assert.equal(previewKind('chart.png'), 'image')
  assert.equal(previewKind('photo.JPEG'), 'image')
  for (const name of ['quote.pdf', 'email.docx', 'deck.key', 'shape.svg', 'Makefile', '.env', 'notes.', '']) assert.equal(previewKind(name), null, name)
})

test('reads the extension from the name only, so a dotfile or a trailing dot has none', () => {
  assert.equal(extensionOf('archive.tar.gz'), 'gz')
  assert.equal(extensionOf('.bashrc'), '')
  assert.equal(extensionOf('notes.'), '')
  assert.equal(extensionOf(null), '')
})

test('offers Preview only up to each kind’s size cap', () => {
  assert.equal(previewable({ name: 'a.txt', size: TEXT_LIMIT }), true)
  assert.equal(previewable({ name: 'a.txt', size: TEXT_LIMIT + 1 }), false)
  assert.equal(previewable({ name: 'a.png', size: IMAGE_LIMIT }), true)
  assert.equal(previewable({ name: 'a.png', size: IMAGE_LIMIT + 1 }), false)
  assert.equal(previewable({ name: 'a.pdf', size: 10 }), false)
  assert.equal(previewable({ name: 'a.md' }), false) // no recorded size: not offered
})

test('writes sizes the way Finder does', () => {
  assert.deepEqual([0, 1, 640, 999, 1000, 14_336, 999_499, 999_999, 1_234_567, 12_500_000, 3_400_000_000].map(formatSize), [
    '0 bytes', '1 byte', '640 bytes', '999 bytes', '1 KB', '14 KB', '999 KB', '1 MB', '1.2 MB', '13 MB', '3.4 GB'
  ])
  assert.equal(formatSize(undefined), '')
  assert.equal(formatSize(-1), '')
})

test('tags each tile with its extension, or FILE', () => {
  assert.deepEqual(['email.docx', 'a.markdown', 'Makefile', 'x.PNG'].map(badgeOf), ['DOCX', 'MD', 'FILE', 'PNG'])
})

test('Open is offered only from a Desktop on the Mac that runs Hermes', () => {
  assert.equal(filesHere({ connection: 'local' }), true)
  assert.equal(filesHere({ connection: 'local', browserHosted: true }), false)
  assert.equal(filesHere({ connection: 'mini-ssh' }), false)
  assert.equal(filesHere({ connection: null }), false)
})

test('lists each file with its name and size, Preview for the kinds it renders, and Open on this Mac', () => {
  const rows = resultFileRows(result([file(0, 'report.md', 2_400), file(1, 'quote.pdf', 88_000)]), { here: true, resultRun: 7 })
  assert.deepEqual(rows, [
    { index: 0, name: 'report.md', badge: 'MD', size: '2 KB', missing: false, preview: true, open: true, path: '/Users/n/out/report.md', where: null },
    { index: 1, name: 'quote.pdf', badge: 'PDF', size: '88 KB', missing: false, preview: false, open: true, path: '/Users/n/out/quote.pdf', where: null }
  ])
})

test('from another Mac the row names the Mac with the file instead of offering Open; Preview still works', () => {
  const [row] = resultFileRows(result([file(0, 'chart.png', 50_000)]), { here: false })
  assert.equal(row.open, false)
  assert.equal(row.preview, true)
  assert.equal(row.where, 'On Studio Mac')
  const [unnamed] = resultFileRows(result([file(0, 'chart.png', 50_000)], { files_mac: null }), { here: false })
  assert.equal(unnamed.where, 'On the Mac that runs Hermes')
})

test('a file moved or deleted since is marked missing and offers neither Preview nor Open', () => {
  const rows = resultFileRows(result([file(0, 'gone.md', 10, { available: false }), file(1, 'later.txt', 10)]), { here: true, missing: [1] })
  assert.deepEqual(rows.map(row => [row.missing, row.preview, row.open, row.where]), [
    [true, false, false, null],
    [true, false, false, null]
  ])
  const [remote] = resultFileRows(result([file(0, 'gone.md', 10, { available: false })]), { here: false })
  assert.equal(remote.where, null)
})

test('lists nothing for a result without files, a question, or a result other than the one on screen', () => {
  assert.deepEqual(resultFileRows(result([])), [])
  assert.deepEqual(resultFileRows({ kind: 'result', run_id: 7, token: 'k:3' }), [])
  assert.deepEqual(resultFileRows(null), [])
  assert.deepEqual(resultFileRows({ ...result([file(0, 'a.md', 1)]), kind: 'question' }), [])
  assert.deepEqual(resultFileRows(result([file(0, 'a.md', 1)]), { resultRun: 8 }), [])
  assert.equal(resultFileRows(result([file(0, 'a.md', 1)]), { resultRun: null }).length, 1)
})

test('a preview is asked for by task, run and index, never by path', () => {
  assert.equal(previewPath('t_1', 7, 0), '/result-files/t_1/7/0')
  assert.equal(previewPath('t 1/..', 7, 2), '/result-files/t%201%2F../7/2')
})

test('shows what the preview route answered, or why it could not', () => {
  assert.deepEqual(previewBody({ status: 'ok', kind: 'markdown', text: '# Hi', name: 'a.md', size: 4 }, 'a.md'), { kind: 'markdown', text: '# Hi' })
  assert.deepEqual(previewBody({ status: 'ok', kind: 'text', text: 'a,b', name: 'a.csv', size: 3 }), { kind: 'text', text: 'a,b' })
  assert.deepEqual(previewBody({ status: 'ok', kind: 'image', media_type: 'image/png', data: 'AAAA', name: 'c.png' }, 'c.png'), { kind: 'image', src: 'data:image/png;base64,AAAA', alt: 'c.png' })
  assert.deepEqual(previewBody({ status: 'missing', name: 'a.md' }), { kind: 'notice', text: 'This file was moved or deleted.', missing: true })
  assert.equal(previewBody({ status: 'too_large' }).text, 'Too large to preview.')
  assert.equal(previewBody({ status: 'not_previewable' }).text, 'No preview for this kind of file.')
  assert.equal(previewBody({ status: 'not_found' }).text, 'This file is no longer part of the result.')
  assert.equal(previewBody({ status: 'unavailable_owner' }).text, "Can't reach the Hermes that has this file.")
  assert.deepEqual(previewBody(null), { kind: 'notice', text: "Couldn't load the preview.", missing: false })
})

test('a failed read says the file is no longer part of the result on a 404, and nothing when a newer view replaced it', () => {
  assert.equal(previewFailure(new Error('404: {"status":"not_found"}')).text, 'This file is no longer part of the result.')
  assert.equal(previewFailure(Object.assign(new Error('nope'), { statusCode: 404 })).text, 'This file is no longer part of the result.')
  assert.equal(previewFailure(new Error('500: boom')).text, "Couldn't load the preview.")
  assert.equal(previewFailure(Object.assign(new Error('old'), { name: 'SupersededError' })), null)
})
