import assert from 'node:assert/strict'
import { test } from 'node:test'

import { askedWord, climbed, listKey, mentionAt, moved, picked, quotedValue, referenceText, rowOf, rowsFor, starters } from '../src/lib/mentions.js'

test('an `@` word is the one the caret ends, at the start or after a space', () => {
  assert.deepEqual(mentionAt('@', 1), { start: 0, query: '', scope: null, value: '', length: 1 })
  assert.deepEqual(mentionAt('see @not', 8), { start: 4, query: 'not', scope: null, value: 'not', length: 4 })
  assert.deepEqual(mentionAt('see @file:src/a', 15), { start: 4, query: 'file:src/a', scope: 'file', value: 'src/a', length: 11 })
  assert.deepEqual(mentionAt('line\n@fo', 8), { start: 5, query: 'fo', scope: null, value: 'fo', length: 3 })
  assert.equal(mentionAt('mail me@home', 12), null, 'inside a word')
  assert.equal(mentionAt('@a b', 4), null, 'a space ends it')
  assert.equal(mentionAt('@a@b', 4), null)
  assert.deepEqual(mentionAt('@notes then', 6)?.query, 'notes', 'only up to the caret')
  assert.equal(mentionAt('@x', undefined), null)
})

test('a word inside a quote it opened runs to the caret, spaces and all, and is asked without the quote (S8)', () => {
  assert.deepEqual(mentionAt('read @`Trip Plans/da', 20), { start: 5, query: 'Trip Plans/da', scope: null, value: 'Trip Plans/da', length: 15, quote: '`' })
  assert.deepEqual(mentionAt('@file:"my no', 12), { start: 0, query: 'file:my no', scope: 'file', value: 'my no', length: 12, quote: '"' })
  assert.deepEqual(mentionAt("@folder:'a b/", 13)?.quote, "'")
  assert.equal(mentionAt('read @file:`Trip Plans/day one.md`', 34), null, 'a closed quote ends it')
  assert.equal(mentionAt('read @file:`Trip Plans/day one.md` ', 35), null)
  assert.equal(mentionAt('@`two\nlines', 11), null, 'never across a line')
  assert.equal(mentionAt('mail me@`x', 10), null, 'inside a word')
  assert.equal(askedWord(mentionAt('@`Trip Plans/', 13).query), '@Trip Plans/')
})

test('a bare kind asks Hermes for that kind; anything else is asked as typed', () => {
  assert.equal(askedWord('file'), '@file:')
  assert.equal(askedWord('folder'), '@folder:')
  assert.equal(askedWord('fil'), '@fil')
  assert.equal(askedWord(''), '@')
  assert.equal(askedWord('file:src'), '@file:src')
})

test('the starters are the six kinds, cut to what is typed', () => {
  assert.deepEqual(
    starters('').map(row => row.text),
    ['@file:', '@folder:', '@url:', '@image:', '@tool:', '@git:']
  )
  assert.deepEqual(
    starters('F').map(row => row.text),
    ['@file:', '@folder:']
  )
  assert.deepEqual(starters('zz'), [])
  assert.equal(starters('g')[0].meta, 'Attach git context')
})

test("Hermes' rows read as the host's list shows them: the kind's icon, the name, where it is", () => {
  assert.deepEqual(rowOf({ text: '@file:./src/main.py', display: './src/main.py', meta: 'src' }), { text: '@file:./src/main.py', kind: 'file', value: './src/main.py', display: 'src/main.py', meta: 'src' })
  assert.deepEqual(rowOf({ text: '@folder:docs/', display: 'docs/' }).kind, 'folder')
  assert.equal(rowOf({ text: '@url:https://www.example.com/a/', display: '' }).display, 'example.com/a')
  assert.equal(rowOf({ text: '@url:not a url' }).display, 'not a url')
  assert.equal(rowOf({ text: '@diff', display: '@diff', meta: 'git diff' }).kind, 'diff')
  assert.equal(rowOf({ text: '@staged' }).kind, 'staged')
  assert.deepEqual(rowOf({ text: '@coder', display: '@coder' }), { text: '@coder', kind: 'other', value: '', display: '@coder', meta: '' })
  assert.equal(rowOf({ text: '@file:', display: '@file:', meta: 'Attach a file reference' }).display, '@file:')
  assert.deepEqual(rowsFor('fo', []).map(row => row.text), ['@folder:'], 'no rows: the starters')
  assert.deepEqual(rowsFor('fo', [{ text: '@file:fo.md' }]).map(row => row.text), ['@file:fo.md'])
})

test('a name with a space or bracket is quoted in a quote it lacks', () => {
  assert.equal(quotedValue('notes.md'), 'notes.md')
  assert.equal(quotedValue('my notes.md'), '`my notes.md`')
  assert.equal(quotedValue('a `b` c'), '"a `b` c"')
  assert.equal(quotedValue('a `b` "c" d'), "'a `b` \"c\" d'")
  assert.equal(referenceText({ text: '@file:my notes.md' }), '@file:`my notes.md`')
  assert.equal(referenceText({ text: '@file:' }), '@file:')
  assert.equal(referenceText({ text: '@diff' }), '@diff')
})

test('a pick puts the reference in with a space after it; a starter stays open for the path', () => {
  const at = text => mentionAt(text, text.length)
  assert.deepEqual(picked('read @no', at('read @no'), rowOf({ text: '@file:notes.md' })), { text: 'read @file:notes.md ', caret: 20, open: false })
  assert.deepEqual(picked('@fi', at('@fi'), rowOf({ text: '@file:' })), { text: '@file:', caret: 6, open: true })
  const middle = 'read @no then'
  assert.deepEqual(picked(middle, mentionAt(middle, 8), rowOf({ text: '@file:notes.md' })), { text: 'read @file:notes.md then', caret: 19, open: false }, 'a space already follows')
  assert.deepEqual(picked('@fi', at('@fi'), rowOf({ text: '@file:my notes.md' })).text, '@file:`my notes.md` ')
})

test('Tab on a folder goes into it and keeps the list open, in the scope that was typed', () => {
  const at = text => mentionAt(text, text.length)
  const folder = rowOf({ text: '@folder:docs', display: 'docs' })
  assert.deepEqual(picked('@do', at('@do'), folder, { into: true }), { text: '@docs/', caret: 6, open: true })
  assert.deepEqual(picked('@folder:do', at('@folder:do'), folder, { into: true }), { text: '@folder:docs/', caret: 13, open: true })
  assert.deepEqual(picked('@do', at('@do'), folder), { text: '@folder:docs ', caret: 13, open: false }, 'Enter takes the folder itself')
  assert.equal(picked('@no', at('@no'), rowOf({ text: '@file:notes.md' }), { into: true }).open, false, 'Tab on a file takes it')
})

test('Tab into a folder named with a space opens a quote and stays in it; Enter closes it (S8)', () => {
  const at = text => mentionAt(text, text.length)
  const trip = rowOf({ text: '@folder:Trip Plans/' })
  assert.deepEqual(picked('read @', at('read @'), trip, { into: true }), { text: 'read @`Trip Plans/', caret: 18, open: true })
  assert.deepEqual(picked('@folder:Tr', at('@folder:Tr'), trip, { into: true }), { text: '@folder:`Trip Plans/', caret: 20, open: true })
  const day = rowOf({ text: '@folder:Trip Plans/Day 1/' })
  assert.equal(picked('@`Trip Plans/', at('@`Trip Plans/'), day, { into: true }).text, '@`Trip Plans/Day 1/', 'the open quote stays')
  const plain = rowOf({ text: '@folder:Trip Plans/docs/' })
  assert.equal(picked('@`Trip Plans/', at('@`Trip Plans/'), plain, { into: true }).text, '@`Trip Plans/docs/')
  assert.equal(picked('@"a b/', at('@"a b/'), rowOf({ text: '@folder:a b/c"d/' }), { into: true }).text, '@`a b/c"d/', 'a quote the path has is never the one opened')
  assert.equal(picked('read @`Trip Plans/da', at('read @`Trip Plans/da'), rowOf({ text: '@file:Trip Plans/day one.md' })).text, 'read @file:`Trip Plans/day one.md` ')
})

test('a pick with the caret before the quote that closes the word takes that quote too (S8, round 2)', () => {
  const typed = '@file:"Trip Plans/da"'
  const before = mentionAt(typed, typed.length - 1)
  assert.equal(before.quote, '"')
  const day = rowOf({ text: '@file:Trip Plans/day one.md' })
  assert.deepEqual(picked(typed, before, day), { text: '@file:`Trip Plans/day one.md` ', caret: 30, open: false })
  const middle = 'read @"Trip Plans/da" then'
  assert.equal(picked(middle, mentionAt(middle, 20), day).text, 'read @file:`Trip Plans/day one.md` then')
  const plain = '@"no"'
  assert.equal(picked(plain, mentionAt(plain, 4), rowOf({ text: '@file:notes.md' })).text, '@file:notes.md ', 'a quote the reference no longer needs goes too')
  // Another quote after the caret is no part of the word; Tab into a folder keeps the closing one.
  const other = "@\"no'"
  assert.equal(picked(other, mentionAt(other, 4), rowOf({ text: '@file:notes.md' })).text, "@file:notes.md '")
  const start = "@file:'Tri'"
  const nested = picked(start, mentionAt(start, start.length - 1), rowOf({ text: "@folder:Trip Planner's/" }), { into: true })
  const file = rowOf({ text: "@file:Trip Planner's/day.md" })
  assert.equal(picked(nested.text, mentionAt(nested.text, nested.caret), file).text, "@file:`Trip Planner's/day.md` ")
  const folder = '@"Trip Plans/"'
  assert.deepEqual(picked(folder, mentionAt(folder, 13), rowOf({ text: '@folder:Trip Plans/Day 1/' }), { into: true }), { text: '@"Trip Plans/Day 1/"', caret: 19, open: true })
})

test('Backspace at the end of a quoted path goes up a folder in the quote, and at the top back to `@` (S8)', () => {
  const at = text => mentionAt(text, text.length)
  assert.deepEqual(climbed('read @`Trip Plans/', at('read @`Trip Plans/')), { text: 'read @', caret: 6 })
  assert.deepEqual(climbed('@`Trip Plans/Day 1/', at('@`Trip Plans/Day 1/')), { text: '@`Trip Plans/', caret: 13 })
  assert.deepEqual(climbed('@file:`Trip Plans/', at('@file:`Trip Plans/')), { text: '@file:', caret: 6 })
  assert.equal(climbed('@`', at('@`')), null, 'an empty quote loses the quote as a letter')
})

test('Backspace at the end of a path goes up a folder, then back to `@`', () => {
  const at = text => mentionAt(text, text.length)
  assert.deepEqual(climbed('see @file:a/b/', at('see @file:a/b/')), { text: 'see @file:a/', caret: 12 })
  assert.deepEqual(climbed('@file:a/', at('@file:a/')), { text: '@file:', caret: 6 })
  assert.deepEqual(climbed('@file:', at('@file:')), { text: '@', caret: 1 })
  assert.deepEqual(climbed('@a/b', at('@a/b')), { text: '@a/', caret: 3 })
  assert.equal(climbed('@abc', at('@abc')), null, 'a plain word loses a letter')
})

test('keys while the list is open: round the rows, take, go in, wait, climb, close; never mid-composition', () => {
  const rows = [{}, {}]
  const key = (name, extra = {}) => ({ key: name, ...extra })
  assert.deepEqual(listKey(key('ArrowDown'), { rows }), { do: 'move', by: 1 })
  assert.deepEqual(listKey(key('ArrowUp'), { rows }), { do: 'move', by: -1 })
  assert.equal(listKey(key('ArrowDown', { metaKey: true }), { rows }), null)
  assert.deepEqual(listKey(key('Enter'), { rows }), { do: 'pick', into: false })
  assert.equal(listKey(key('Enter', { shiftKey: true }), { rows }), null, 'Shift+Return is a new line')
  assert.deepEqual(listKey(key('Tab'), { rows }), { do: 'pick', into: true })
  assert.equal(listKey(key('Tab', { shiftKey: true }), { rows }), null)
  assert.deepEqual(listKey(key('Tab'), { rows: [], loading: true }), { do: 'wait' })
  assert.deepEqual(listKey(key('Enter'), { rows: [], loading: true }), { do: 'wait' }, 'nothing listed yet: Return sends nothing')
  assert.deepEqual(listKey(key('Enter'), { rows, loading: true }), { do: 'wait' }, "the rows are an earlier word's: Return takes none")
  assert.deepEqual(listKey(key('Tab'), { rows, loading: true }), { do: 'wait' })
  assert.equal(listKey(key('Enter', { shiftKey: true }), { rows, loading: true }), null, 'Shift+Return is still a new line')
  assert.deepEqual(listKey(key('ArrowDown'), { rows, loading: true }), { do: 'move', by: 1 })
  assert.equal(listKey(key('Tab'), { rows: [], loading: false }), null)
  assert.equal(listKey(key('Enter'), { rows: [] }), null, 'nothing to take: Return sends')
  assert.deepEqual(listKey(key('Backspace'), { rows, atEnd: true }), { do: 'climb' })
  assert.equal(listKey(key('Backspace'), { rows, atEnd: false }), null)
  assert.deepEqual(listKey(key('Escape'), { rows: [] }), { do: 'close' })
  assert.equal(listKey(key('Enter', { isComposing: true }), { rows }), null)
  assert.equal(listKey(key('Enter', { nativeEvent: { isComposing: true } }), { rows }), null)
  assert.equal(listKey(key('Enter', { keyCode: 229 }), { rows }), null)
  assert.equal(listKey(key('a'), { rows }), null)
})

test('the highlight goes round the list', () => {
  assert.equal(moved(0, 1, 3), 1)
  assert.equal(moved(2, 1, 3), 0)
  assert.equal(moved(0, -1, 3), 2)
  assert.equal(moved(0, 1, 0), 0)
})
