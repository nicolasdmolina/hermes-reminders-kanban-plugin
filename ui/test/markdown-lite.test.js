import assert from 'node:assert/strict'
import test from 'node:test'

import { inlineSpans, markdownBlocks } from '../src/lib/markdown-lite.js'

test('a result reads as headings, lists, code and paragraphs', () => {
  const blocks = markdownBlocks('## Summary\nDone in **two** steps.\nSecond line.\n\n- one\n- two\n\n1. first\n2) second\n\n```\nx = 1\n```\nTail')
  assert.deepEqual(blocks, [
    { type: 'h', text: 'Summary' },
    { type: 'p', text: 'Done in **two** steps.\nSecond line.' },
    { type: 'ul', items: ['one', 'two'] },
    { type: 'ol', start: 1, items: ['first', 'second'] },
    { type: 'pre', text: 'x = 1' },
    { type: 'p', text: 'Tail' }
  ])
})

test('a numbered list that resumes after something else goes on counting', () => {
  const blocks = markdownBlocks('1. Install\n- brew\n2. Run\n```\ngo\n```\n3. Done')
  assert.deepEqual(blocks.filter(block => block.type === 'ol'), [
    { type: 'ol', start: 1, items: ['Install'] },
    { type: 'ol', start: 2, items: ['Run'] },
    { type: 'ol', start: 3, items: ['Done'] }
  ])
})

test("a list indented under an item is that item's own list, at any depth and of either kind", () => {
  assert.deepEqual(markdownBlocks('- Harbor\n  - Two coats\n    1. Sand\n    2. Paint\n  - Dries fast\n- Northline\n\n1. First\n   - detail\n2. Second'), [
    { type: 'ul', items: ['Harbor', { type: 'ul', items: ['Two coats', { type: 'ol', start: 1, items: ['Sand', 'Paint'] }, 'Dries fast'] }, 'Northline'] },
    { type: 'ol', start: 1, items: ['First', { type: 'ul', items: ['detail'] }, 'Second'] }
  ])
  // One space is a sloppy sibling, and a paragraph ends the lists above it.
  assert.deepEqual(markdownBlocks('- a\n - b\n\nText\n  - c'), [{ type: 'ul', items: ['a', 'b'] }, { type: 'p', text: 'Text' }, { type: 'ul', items: ['c'] }])
  // The other kind of list at the same depth starts its own list under the same item.
  assert.deepEqual(markdownBlocks('- a\n  1. x\n  - y'), [{ type: 'ul', items: ['a', { type: 'ol', start: 1, items: ['x'] }, { type: 'ul', items: ['y'] }] }])
})

test('text indented under a bullet goes on with that bullet, so the steps after it stay under it', () => {
  assert.deepEqual(markdownBlocks('- Prep the door\n  It takes an hour.\n  1. Sand\n  2. Prime\n- Paint'), [
    { type: 'ul', items: ['Prep the door\nIt takes an hour.', { type: 'ol', start: 1, items: ['Sand', 'Prime'] }, 'Paint'] }
  ])
  // The same after a blank line, and under a numbered item.
  assert.deepEqual(markdownBlocks('1. First\n\n   More about it.\n   - detail\n2. Second'), [{ type: 'ol', start: 1, items: ['First\nMore about it.', { type: 'ul', items: ['detail'] }, 'Second'] }])
  // Under a nested item it goes on with that one.
  assert.deepEqual(markdownBlocks('- a\n  - b\n    more b\n  - c'), [{ type: 'ul', items: ['a', { type: 'ul', items: ['b\nmore b', 'c'] }] }])
  // After a list under the item it is that item's next paragraph, and the bullets after it are still the item's.
  assert.deepEqual(markdownBlocks('- a\n  - b\n\n  More about a.\n  Still a.\n  - c\n- d'), [
    { type: 'ul', items: ['a', { type: 'ul', items: ['b'] }, { type: 'p', text: 'More about a.\nStill a.' }, { type: 'ul', items: ['c'] }, 'd'] }
  ])
  assert.deepEqual(markdownBlocks('- a\n  - b\n    - c\n\n    More about b.\n    - e\n  - f'), [
    { type: 'ul', items: ['a', { type: 'ul', items: ['b', { type: 'ul', items: ['c'] }, { type: 'p', text: 'More about b.' }, { type: 'ul', items: ['e'] }, 'f'] }] }
  ])
  // Text that is not indented under the item ends the list, as does indented text with no list above.
  assert.deepEqual(markdownBlocks('- a\nText\n  1. x'), [{ type: 'ul', items: ['a'] }, { type: 'p', text: 'Text' }, { type: 'ol', start: 1, items: ['x'] }])
  assert.deepEqual(markdownBlocks('Intro\n  indented'), [{ type: 'p', text: 'Intro\n  indented' }])
})

test('a table is a table: its header, its rows, and how each column lines up', () => {
  assert.deepEqual(markdownBlocks('| Brand | Price | Dry |\n| :--- | ---: | :-: |\n| Harbor **Coat** | $42 | 2 h |\n| Northline | $31 |\nafter'), [
    { type: 'table', head: ['Brand', 'Price', 'Dry'], align: [null, 'right', 'center'], rows: [['Harbor **Coat**', '$42', '2 h'], ['Northline', '$31', '']] },
    { type: 'p', text: 'after' }
  ])
  // A result cut short mid-row keeps that row's words in the table.
  assert.deepEqual(markdownBlocks('| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 ye')[0].rows, [['1', '2'], ['3', '4 ye']])
  // A pipe a cell escapes is that cell's own text.
  assert.deepEqual(markdownBlocks('| a | b |\n|---|---|\n| 1 \\| 2 | 3 |')[0].rows, [['1 | 2', '3']])
})

test('a pipe inside inline code stays in its cell, and a row with too many cells loses no text', () => {
  const rows = row => markdownBlocks(`| Step | Command | Speed |\n|---|---|---|\n${row}`)[0].rows
  assert.deepEqual(rows('| Count | `grep foo | sort` | fast |'), [['Count', '`grep foo | sort`', 'fast']])
  assert.deepEqual(rows('| Count | `a \\| b` and c \\| d | fast |'), [['Count', '`a | b` and c | d', 'fast']])
  // Code fenced by two backticks, which is how code that holds a backtick is written.
  assert.deepEqual(rows('| Branch | ``git branch --show-current | head -1`` | fast |'), [['Branch', '``git branch --show-current | head -1``', 'fast']])
  assert.deepEqual(rows("| Clean | ``sed 's/`//g' notes | sort`` | fast |"), [['Clean', "``sed 's/`//g' notes | sort``", 'fast']])
  // A lone backtick is no code: the pipes after it still split.
  assert.deepEqual(rows('| 5` tall | wide | flat |'), [['5` tall', 'wide', 'flat']])
  // More cells than the header has columns: the last column keeps the rest of the row's words.
  assert.deepEqual(rows('| a | b | c | d | e |'), [['a', 'b', 'c | d | e']])
  assert.deepEqual(rows('| a | b | c | | |'), [['a', 'b', 'c']])
})

test('a table written without its outer pipes is a table; a sentence with a pipe is not', () => {
  assert.deepEqual(markdownBlocks('Prices:\nBrand | Price\n--- | ---:\nHarbor | $42\nNorthline | $31\n\nDone'), [
    { type: 'p', text: 'Prices:' },
    { type: 'table', head: ['Brand', 'Price'], align: [null, 'right'], rows: [['Harbor', '$42'], ['Northline', '$31']] },
    { type: 'p', text: 'Done' }
  ])
  // Under a header rule a row may drop its outer pipes: it stays in the table.
  assert.deepEqual(markdownBlocks('| Brand | Price |\n|---|---|\nHarbor | $42\n| Northline | $31 |')[0].rows, [['Harbor', '$42'], ['Northline', '$31']])
  // No rule line under it, or a rule of another width: a sentence with a pipe stays a sentence.
  assert.deepEqual(markdownBlocks('Use a | b here\nand c | d there'), [{ type: 'p', text: 'Use a | b here\nand c | d there' }])
  assert.deepEqual(markdownBlocks('Use a | b here\n---|---|---'), [{ type: 'p', text: 'Use a | b here\n---|---|---' }])
  assert.deepEqual(markdownBlocks('| a | b |\nc | d'), [{ type: 'pre', text: '| a | b |' }, { type: 'p', text: 'c | d' }])
})

test('a bullet, a numbered step or a heading right under a table is its own block, pipe or not', () => {
  assert.deepEqual(markdownBlocks('| a | b |\n|---|---|\n| 1 | 2 |\n- Source: [Paint | Store](https://example.com/paint)\n## Next | step\n1. One | two'), [
    { type: 'table', head: ['a', 'b'], align: [null, null], rows: [['1', '2']] },
    { type: 'ul', items: ['Source: [Paint | Store](https://example.com/paint)'] },
    { type: 'h', text: 'Next | step' },
    { type: 'ol', start: 1, items: ['One | two'] }
  ])
  // Nor does a bullet with a pipe head a table when a rule line follows it.
  assert.deepEqual(markdownBlocks('- a | b\n--- | ---'), [{ type: 'ul', items: ['a | b'] }, { type: 'p', text: '--- | ---' }])
})

test('a preview cut right after a table row keeps its cut mark, after the table', () => {
  const table = rows => ({ type: 'table', head: ['a', 'b'], align: [null, null], rows })
  assert.deepEqual(markdownBlocks('| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |…'), [table([['1', '2'], ['3', '4']]), { type: 'p', text: '…' }])
  assert.deepEqual(markdownBlocks('| a | b |\n|---|---|…'), [table([]), { type: 'p', text: '…' }])
  // Cut inside a cell, the mark is that cell's own.
  assert.deepEqual(markdownBlocks('| a | b |\n|---|---|\n| 1 | 2 ye…'), [table([['1', '2 ye…']])])
  // A line that is only the mark ends the table the same way.
  assert.deepEqual(markdownBlocks('| a | b |\n|---|---|\n| 1 | 2 |\n…'), [table([['1', '2']]), { type: 'p', text: '…' }])
})

test("an ellipsis a cell holds is that cell's text, and the rows after it stay in the table", () => {
  const table = rows => ({ type: 'table', head: ['Step', 'State'], align: [null, null], rows })
  assert.deepEqual(markdownBlocks('Step | State\n--- | ---\nReview | …\nShip | done'), [table([['Review', '…'], ['Ship', 'done']])])
  assert.deepEqual(markdownBlocks('| Step | State |\n|---|---|\n| Review |…\n| Ship | done |'), [table([['Review', '…'], ['Ship', 'done']])])
  // The same as the last row: only a mark tight against a closed row's last pipe is the cut's.
  assert.deepEqual(markdownBlocks('Step | State\n--- | ---\nReview | …'), [table([['Review', '…']])])
})

test('piped lines with no header rule stay the text they are; prose that starts with a year is prose', () => {
  assert.deepEqual(markdownBlocks('| a | b |\n| 1 | 2 |\nafter'), [
    { type: 'pre', text: '| a | b |\n| 1 | 2 |' },
    { type: 'p', text: 'after' }
  ])
  assert.deepEqual(markdownBlocks('| a | b |\n|---|\n| 1 | 2 |'), [{ type: 'pre', text: '| a | b |\n| 1 | 2 |' }])
  assert.deepEqual(markdownBlocks('2024 was a good year'), [{ type: 'p', text: '2024 was a good year' }])
})

test('inline marks and links become spans', () => {
  assert.deepEqual(inlineSpans('Use `npm test`, **now**, *please*: [docs](https://example.com/a)'), [
    { text: 'Use ' },
    { code: 'npm test' },
    { text: ', ' },
    { text: 'now', bold: true },
    { text: ', ' },
    { text: 'please', italic: true },
    { text: ': ' },
    { href: 'https://example.com/a', label: 'docs' }
  ])
})

test('code fenced by two or more backticks is code, without its backticks', () => {
  assert.deepEqual(inlineSpans('Run ``git branch | head -1`` now, then `` echo `date` `` and `x`'), [
    { text: 'Run ' },
    { code: 'git branch | head -1' },
    { text: ' now, then ' },
    { code: 'echo `date`' },
    { text: ' and ' },
    { code: 'x' }
  ])
  // A run with no run of its own length after it is plain text.
  assert.deepEqual(inlineSpans('two `` ticks and one ` tick'), [{ text: 'two `` ticks and one ` tick' }])
})

test('stars that are not emphasis stay stars', () => {
  for (const text of ['2 * 3 * 4 and a lone ** mark', 'Updated *.test.js and *.spec.js files', 'a*b*c', 'snake_case_name', '*.test.js, *.spec.js and src/*', '*args, **kwargs and **']) {
    assert.deepEqual(inlineSpans(text), [{ text }])
  }
})

test('a link inside bold or code keeps its address clean', () => {
  assert.deepEqual(inlineSpans('**[Docs](https://example.com/d)** and **see https://x.com**'), [
    { href: 'https://example.com/d', label: 'Docs', bold: true },
    { text: ' and ' },
    { text: 'see ', bold: true },
    { href: 'https://x.com', label: 'https://x.com', bold: true }
  ])
  assert.deepEqual(inlineSpans('`curl https://example.com/a_b`'), [{ code: 'curl https://example.com/a_b' }])
  assert.deepEqual(inlineSpans('see https://example.com/a_b` then'), [{ text: 'see ' }, { href: 'https://example.com/a_b', label: 'https://example.com/a_b' }, { text: '` then' }])
})

test('an unclosed code fence still shows as code, and plain text is one paragraph', () => {
  assert.deepEqual(markdownBlocks('```js\nlet a'), [{ type: 'pre', text: 'let a' }])
  assert.deepEqual(markdownBlocks('just text'), [{ type: 'p', text: 'just text' }])
})

test('Windows line endings read the same as plain ones', () => {
  assert.deepEqual(markdownBlocks('# Title\r\n- one\r\n- two'), [{ type: 'h', text: 'Title' }, { type: 'ul', items: ['one', 'two'] }])
})

test('a header rule of bare dashes is a rule, not a bullet', () => {
  assert.deepEqual(markdownBlocks('| Task | State |\n- | -\n| Prep | Done |'), [{ type: 'table', head: ['Task', 'State'], align: [null, null], rows: [['Prep', 'Done']] }])
  assert.deepEqual(markdownBlocks('Task | State\n- | -\nPrep | Done'), [{ type: 'table', head: ['Task', 'State'], align: [null, null], rows: [['Prep', 'Done']] }])
})

test('a preview cut after a row with no opening pipe still shows after the table', () => {
  assert.deepEqual(markdownBlocks('Step | State |\n--- | --- |\nReview | Done |…'), [
    { type: 'table', head: ['Step', 'State'], align: [null, null], rows: [['Review', 'Done']] },
    { type: 'p', text: '…' }
  ])
})

test('two paragraphs under a bullet stay two paragraphs', () => {
  assert.deepEqual(markdownBlocks('- Prep\n  - Sand\n\n  Wear a mask.\n\n  Let it dry.\n  - Prime'), [
    { type: 'ul', items: ['Prep', { type: 'ul', items: ['Sand'] }, { type: 'p', text: 'Wear a mask.' }, { type: 'p', text: 'Let it dry.' }, { type: 'ul', items: ['Prime'] }] }
  ])
})

test('a code fence ends only on a run of its own mark at least as long, as the backend reads one', () => {
  // Review round 3, F20: three backticks inside a four-backtick fence are code.
  assert.deepEqual(markdownBlocks('````md\n```\n````\n/tmp/report.md'), [{ type: 'pre', text: '```' }, { type: 'p', text: '/tmp/report.md' }])
  assert.deepEqual(markdownBlocks('```\na\n`````\nb'), [{ type: 'pre', text: 'a' }, { type: 'p', text: 'b' }])
  // A line that starts with the run and goes on is code, not the end.
  assert.deepEqual(markdownBlocks('```\na\n```js\nb\n```\nc'), [{ type: 'pre', text: 'a\n```js\nb' }, { type: 'p', text: 'c' }])
  // Tildes fence code too, and neither mark ends the other's fence.
  assert.deepEqual(markdownBlocks('~~~\n```\n~~~\nc'), [{ type: 'pre', text: '```' }, { type: 'p', text: 'c' }])
  // A fence may open a list item; a backtick after a backtick run means it is not a fence.
  assert.deepEqual(markdownBlocks('- ```\n  a\n  ```\nc'), [{ type: 'pre', text: '  a' }, { type: 'p', text: 'c' }])
  assert.deepEqual(markdownBlocks('```a`b\nc'), [{ type: 'p', text: '```a`b\nc' }])
})
