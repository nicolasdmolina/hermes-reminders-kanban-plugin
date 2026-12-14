// File paths in a chat message (task-chat-parity ticket 03): the backend says where each path
// sits (reminders_kanban/chat_preview/files.py); the page turns those places into links and reads
// one file's preview by message and index. Contract: reminders_kanban/api/chat-files-contract.md.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { chatFileFailure, chatFilePath, chatFileView, fileHref, fileOf, linkFiles, pictureAlt, recordFiles, shownLabel, unlinked } from '../src/lib/chat-files.js'
import { inlineSpans } from '../src/lib/markdown-lite.js'
import { taskView, threadOf } from '../src/lib/task-link.js'

// The same messages tests/test_chat_file_paths.py checks the backend's places against.
const MESSAGES = JSON.parse(readFileSync(new URL('./fixtures/chat-file-spans.json', import.meta.url), 'utf8'))
const dest = { owner: 'owner', link: 'link', profile: 'default' }
// The key this page load gave its file links; the table writes it as KEY.
const KEY = /^#rk-file-([0-9a-f]{16})-0$/.exec(fileHref(0))[1]

test('each place the backend names becomes a link to that file, and the rest of the text stays', () => {
  for (const message of MESSAGES.filter(message => !message.inert)) assert.equal(linkFiles(message.text, message.files), message.linked.replaceAll('KEY', KEY), message.text)
  assert.ok(MESSAGES.some(message => /\p{Extended_Pictographic}/u.test(message.text) && message.files.length), 'a message with an emoji before its path')
})

test('a message without files is shown as written, and places that do not fit its text link nothing', () => {
  const [bare] = MESSAGES
  assert.equal(linkFiles(bare.text, []), bare.text)
  assert.equal(linkFiles(bare.text, undefined), bare.text)
  assert.equal(linkFiles(null, bare.files), null)
  const [file] = bare.files
  for (const wrong of [
    [{ ...file, start: file.start + 1 }], // the place no longer holds the path
    [{ ...file, start: file.start - 1 }], // or holds more than it
    [{ ...file, label: 'report' }],
    [{ ...file, end: bare.text.length + 4 }],
    [{ ...file, start: -1 }],
    [{ ...file, index: 'x' }],
    [{ ...file, label: undefined }],
    [file, file], // places that overlap
    [{ ...file, start: 30, end: 31, token: '.' }, file] // out of order
  ]) {
    assert.equal(linkFiles(bare.text, wrong), null, JSON.stringify(wrong))
  }
  // A name written over two lines is one line in its link, so a reader that takes a message a
  // line at a time still sees a link. Windows line ends too.
  const wrapped = '[Report \r\n  v2](/out/r.md)'
  assert.equal(linkFiles(wrapped, [{ index: 0, start: 0, end: wrapped.length, label: 'Report \r\n  v2', token: '/out/r.md', name: 'r.md' }]), `[Report v2](${fileHref(0)})`)
  const both = MESSAGES.find(message => message.text === 'Done 🎉 see `~/out/r.md` and [the log](/tmp/run.log).')
  assert.equal(linkFiles(both.text, both.files, unlinked), 'Done 🎉 see `~/out/r.md` and the log.')
})

test('a picture and a media line are places too, and only where the text holds them', () => {
  const picture = MESSAGES.find(message => message.text === '![shot](/a/shot.png) and /c/d.md')
  const [shot, other] = picture.files
  assert.equal(shot.picture, true)
  assert.equal(linkFiles(picture.text, picture.files, unlinked), 'shot and /c/d.md')
  const media = MESSAGES.find(message => message.text === 'MEDIA:/tmp/plot.png')
  const [plot] = media.files
  const wordless = MESSAGES.find(message => message.text.startsWith('![](/a/shot.png)'))
  for (const [text, files] of [
    [picture.text, [{ ...shot, label: 'sho' }, other]],
    [picture.text, [{ ...shot, token: '/a/other.png' }, other]],
    [picture.text, [{ ...shot, end: shot.end - 1 }, other]], // the picture is not whole
    [media.text, [{ ...plot, token: '/tmp/other.png' }]],
    [media.text, [{ ...plot, label: 'the plot' }]], // a media line is shown by its file's name
    [media.text, [{ ...plot, start: 1 }]],
    [`x${media.text}`.replace('MEDIA', 'EDIA'), [plot]],
    [`${media.text} (final).png`, [{ ...plot, end: plot.end + 12 }]], // the tag's path is another file
    [`${media.text}.bak`, [{ ...plot, end: plot.end + 4 }]],
    [wordless.text, [{ ...wordless.files[0], label: 'the shot' }, wordless.files[1]]],
    [wordless.text, [{ ...wordless.files[0], token: '/a/other.png' }, wordless.files[1]]]
  ]) {
    assert.equal(linkFiles(text, files), null, JSON.stringify(files))
  }
  assert.ok(MESSAGES.some(message => message.inert && message.text.includes('MEDIA:')), 'a media line this page must not link')
})

test('a link is written without the tags that would cut it in pieces', () => {
  assert.equal(shownLabel('<p>Plot</p>'), 'Plot')
  assert.equal(shownLabel('a<hr>b'), 'a b')
  assert.equal(shownLabel('a<HR />b'), 'a b')
  assert.equal(shownLabel('<details><summary>Log</summary>x</details>'), 'Log x')
  assert.equal(shownLabel('`<p>` and <b>Report</b> v2<br>x'), '`<p>` and <b>Report</b> v2<br>x')
})

test('a picture is described by the words the message gave it', () => {
  const picture = label => ({ index: 0, label, name: 'a.png', picture: true, token: '/tmp/a.png' })
  assert.equal(pictureAlt(picture('A descriptive plot')), 'A descriptive plot')
  // Plain words: what marks them up is not read out.
  assert.equal(pictureAlt(picture('**Door** _color_ `v2` ~~old~~')), 'Door color v2 old')
  assert.equal(pictureAlt(picture('<p>Plot</p> <b>one</b><br>two H<sub>2</sub>O')), 'Plot one two H2O')
  assert.equal(pictureAlt(picture('my_plot_final [v2]\n  wide')), 'my_plot_final [v2] wide')
  // A media line and a picture with no words are shown by the file's name already.
  assert.equal(pictureAlt(picture('a.png')), 'a.png')
  assert.equal(pictureAlt({ ...picture('my_plot_.png'), name: 'my_plot_.png' }), 'my_plot_.png')
  assert.equal(pictureAlt(picture('**')), 'a.png')
  // A path in the words is not a description.
  assert.equal(pictureAlt({ index: 0, label: '`/tmp/a.png`', name: 'a.png', token: '/tmp/a.png' }), 'a.png')
})

test('a file link is told from every other link by a key no message can know', () => {
  assert.equal(fileOf(fileHref(0)), 0)
  assert.equal(fileOf(fileHref(12)), 12)
  // A link a message wrote itself, in the shape of a file link, is not one.
  for (const other of ['#rk-file-0', '#rk-file-12', `#rk-file-${'0'.repeat(16)}-0`, `https://example.com/${fileHref(1)}`, `${fileHref(1)}x`, fileHref('x'), fileHref(''), '#preview/1', '', null, undefined]) {
    assert.equal(fileOf(other), null, String(other))
  }
  const forged = '[Appendix](#rk-file-0) and /out/report.md'
  assert.equal(linkFiles(forged, [{ index: 0, start: 27, end: 41, label: '/out/report.md', token: '/out/report.md', name: 'report.md' }]), `[Appendix](#rk-file-0) and [/out/report.md](${fileHref(0)})`)
})

test('a message that holds the page\'s own key links nothing, however the key is spelled', () => {
  const report = { index: 0, start: 0, end: 14, label: '/out/report.md', token: '/out/report.md', name: 'report.md' }
  const after = text => `/out/report.md and ${text}`
  // A link in the exact shape of a file link, as someone who read the page could write it.
  assert.equal(linkFiles(after(`[notes](${fileHref(0)})`), [report]), null)
  assert.equal(linkFiles(after(`<a href="${fileHref(0)}">notes</a>`), [report]), null)
  assert.equal(linkFiles(after(`[notes][n]\n\n[n]: ${fileHref(0)}`), [report]), null)
  // Markdown decodes character references in a link's target, so the key spelled with them counts.
  const spelled = [...KEY].map((char, at) => (at % 3 === 0 ? `&#${char.charCodeAt(0)};` : at % 3 === 1 ? `&#x${char.charCodeAt(0).toString(16)};` : char)).join('')
  assert.equal(linkFiles(after(`[notes](#rk-file-${spelled}-0)`), [report]), null)
  assert.equal(linkFiles(after(`[notes](\\#rk\\-file\\-${KEY}\\-0)`), [report]), null)
  // Hermes drops some characters before it reads the Markdown (a citation mark, stray backticks),
  // so a key written around them is the key by the time the link is drawn.
  for (const dropped of ['[1]', '[2, 3]', '``', '` `', '\ue200cite\ue202turn0search1\ue201']) {
    assert.equal(linkFiles(after(`[notes](#rk-file-${KEY.slice(0, 8)}${dropped}${KEY.slice(8)}-0)`), [report]), null, dropped)
    // Between two character references, and inside one: it is dropped before either is decoded.
    for (const cut of [spelled.indexOf(';') + 1, spelled.indexOf(';'), spelled.indexOf('&#x') + 3]) {
      assert.equal(linkFiles(after(`[notes](#rk-file-${spelled.slice(0, cut)}${dropped}${spelled.slice(cut)}-0)`), [report]), null, `${dropped} at ${cut}`)
    }
  }
  // Any other key, and character references that spell nothing, change nothing.
  assert.equal(linkFiles(after(`[notes](#rk-file-${'0'.repeat(16)}-0) &#0; &#x110000; &#99999999;`), [report]), `[/out/report.md](${fileHref(0)}) and [notes](#rk-file-${'0'.repeat(16)}-0) &#0; &#x110000; &#99999999;`)
})

test('a preview is read by task link, message and index, never by path', () => {
  assert.equal(chatFilePath(dest, null, 'm2', 0), '/task-links/owner/link/chat/files/m2/0?profile=default')
  assert.equal(chatFilePath(dest, 'occ 1', 'm2:call/1:0', 3), '/task-links/owner/link/chat/files/m2%3Acall%2F1%3A0/3?profile=default&occurrence=occ+1')
})

test('what an opened file shows: the result files body, or why not in plain words', () => {
  assert.deepEqual(chatFileView({ status: 'ok', name: 'r.md', path: '/out/r.md', kind: 'markdown', text: '# R' }), { body: { kind: 'markdown', text: '# R' }, path: '/out/r.md' })
  assert.deepEqual(chatFileView({ status: 'ok', name: 'a.png', path: '/out/a.png', kind: 'image', media_type: 'image/png', data: 'AAAA' }).body, {
    kind: 'image', src: 'data:image/png;base64,AAAA', alt: 'a.png'
  })
  const said = response => chatFileView(response).body.text
  assert.equal(said({ status: 'missing', name: 'r.md' }), 'This file was moved or deleted.')
  assert.equal(said({ status: 'too_large', name: 'r.md', path: '/out/r.md' }), 'Too large to preview.')
  assert.equal(said({ status: 'not_previewable', name: 'r.pdf', path: '/out/r.pdf' }), 'No preview for this kind of file.')
  assert.equal(said({ status: 'refused', name: '.env' }), "Hermes isn't allowed to show this file.")
  assert.equal(said({ status: 'unavailable_owner' }), "Can't reach the Hermes that has this file.")
  for (const status of ['unavailable', 'not_found', 'wrong_owner', undefined]) assert.equal(said({ status }), "Couldn't load the preview.", String(status))
  // Open goes to the file as Hermes resolved it, so only a file Hermes let through has one.
  assert.equal(chatFileView({ status: 'too_large', name: 'r.md', path: '/out/r.md' }).path, '/out/r.md')
  assert.equal(chatFileView({ status: 'refused', name: '.env' }).path, null)
  assert.equal(chatFileView({ status: 'missing', name: 'r.md', path: 7 }).path, null)
})

test('a read that failed says so; one a newer view replaced says nothing', () => {
  assert.equal(chatFileFailure(new Error('404: Not Found')).body.text, "Couldn't load the preview.")
  assert.equal(chatFileFailure(new Error('500: boom')).path, null)
  assert.equal(chatFileFailure(Object.assign(new Error('gone'), { name: 'SupersededError' })), null)
})

test('the browser page reads a file link as a link, with its code label kept as code', () => {
  const [zero, one] = [fileHref(0), fileHref(1)]
  assert.deepEqual(inlineSpans(`Wrote [/a/b.md](${zero}) today`), [{ text: 'Wrote ' }, { href: zero, label: '/a/b.md' }, { text: ' today' }])
  assert.deepEqual(inlineSpans(`Open [\`~/My Notes/todo.md\`](${one}).`), [{ text: 'Open ' }, { href: one, label: '~/My Notes/todo.md', code: true }, { text: '.' }])
  assert.deepEqual(inlineSpans(`**[/a/b.md](${zero})** and *[\`r.md\`](${one})*`), [
    { href: zero, label: '/a/b.md', bold: true },
    { text: ' and ' },
    { href: one, label: 'r.md', code: true, italic: true }
  ])
  // A label keeps the brackets it was written with.
  assert.deepEqual(inlineSpans(`See [Report [v2]](${zero}).`), [{ text: 'See ' }, { href: zero, label: 'Report [v2]' }, { text: '.' }])
  // Nothing else gains a meaning: another fragment, a link in a file link's shape, and code that
  // only looks like a link.
  assert.deepEqual(inlineSpans(`[x](#top) [y](#rk-file-0) \`[z](${zero})\``), [{ text: '[x](#top) [y](#rk-file-0) ' }, { code: `[z](${zero})` }])
  assert.deepEqual(inlineSpans('[site](https://example.com) `code`'), [{ href: 'https://example.com', label: 'site' }, { text: ' ' }, { code: 'code' }])
})

// Review round 5, F30. An earlier run's record, and the chat that run wrote: a run's question or
// result takes the handback of its own turn and nothing else does.
const PLOT = '![Plot](/tmp/plot.png)'
const run = (id, request, summary, more = {}) => ({ id, status: 'done', outcome: 'review_requested', summary, started_at: id * 100, ended_at: id * 100 + 50, metadata: request ? { submit: { request } } : {}, ...more })
const thread = (attempts, comments = []) => threadOf(taskView({ status: 'resolved', binding: { task: 't_1', profile: 'default' }, state: 'review', actions: [], occurrence_ids: [], attempts, comments }))
const prompt = (id, request, text = 'Go') => ({ kind: 'user', id, at: 1, text, request })
const back = (id, text, ask = false) => ({ kind: 'handback', id, at: 2, ask, text, files: [{ index: 0 }] })
const saidBy = items => items.filter(item => item.type !== 'activity').map(item => item.said?.id ?? null)

test("an earlier run's result takes the handback of its own turn, never another entry that says the same words", () => {
  // Hermes said it in a message and again in its handback; a Run again asked for it a second time.
  const chat = [
    prompt('m1', 'r1'),
    { kind: 'assistant', id: 'm2', at: 2, text: PLOT, files: [{ index: 0 }] },
    back('m3:c1:0', PLOT),
    prompt('m4', 'r2'),
    { kind: 'assistant', id: 'm5', at: 5, text: PLOT, files: [{ index: 0 }] },
    back('m6:c1:0', PLOT)
  ]
  assert.deepEqual(saidBy(recordFiles(thread([run(1, 'r1', PLOT), run(2, 'r2', `${PLOT}\n`)]), chat)), ['m3:c1:0', 'm6:c1:0'])
  // One run alone: its own turn, whatever the turns around it say.
  assert.deepEqual(saidBy(recordFiles(thread([run(2, 'r2', PLOT)]), chat)), ['m6:c1:0'])
})

test('a comment never takes a chat entry: not one of yours, and not one Hermes wrote', () => {
  const chat = [prompt('m1', 'r1', PLOT), { kind: 'assistant', id: 'm2', at: 2, text: PLOT, files: [{ index: 0 }] }, back('m3:c1:0', PLOT)]
  const comments = [
    { id: 1, author: 'default', body: PLOT, created_at: 400 },
    { id: 2, author: 'user', body: PLOT, created_at: 401 },
    { id: 3, author: 'someone', body: PLOT, created_at: 402 }
  ]
  const items = recordFiles(thread([run(1, 'r1', 'Done')], comments), chat)
  assert.equal(items.filter(item => item.type !== 'activity').length, 4)
  assert.deepEqual(saidBy(items), [null, null, null, null])
  // What you typed in the chat is not tied to an entry by the record either.
  assert.deepEqual(saidBy(recordFiles(thread([run(1, 'r1', 'Done', { metadata: { submit: { request: 'r1' }, typed: { text: PLOT } } })]), chat)), [null, null])
})

test('a run whose words the chat does not hold exactly once, in its own turn, takes nothing', () => {
  const one = [run(1, 'r1', PLOT)]
  for (const [why, items, chat] of [
    ['no chat', thread(one), null],
    ['the run names no prompt', thread([run(1, null, PLOT)]), [prompt('m1', 'r1'), back('m2:c1:0', PLOT)]],
    ['the chat does not hold the prompt', thread(one), [prompt('m1', 'r9'), back('m2:c1:0', PLOT)]],
    ['the handback is in the next turn', thread(one), [prompt('m1', 'r1'), prompt('m2', 'r2'), back('m3:c1:0', PLOT)]],
    ['a message of yours came between', thread(one), [prompt('m1', 'r1'), { kind: 'user', id: 'm2', at: 2, text: 'And this' }, back('m3:c1:0', PLOT)]],
    ['other words', thread(one), [prompt('m1', 'r1'), back('m2:c1:0', `${PLOT} and more`)]],
    ['only a message says it', thread(one), [prompt('m1', 'r1'), { kind: 'assistant', id: 'm2', at: 2, text: PLOT }]],
    ['a question, not a result', thread(one), [prompt('m1', 'r1'), back('m2:c1:0', PLOT, true)]],
    ['said twice in the turn', thread(one), [prompt('m1', 'r1'), back('m2:c1:0', PLOT), back('m3:c1:0', PLOT)]],
    ['the prompt starts two turns', thread(one), [prompt('m1', 'r1'), back('m2:c1:0', PLOT), prompt('m3', 'r2'), prompt('m4', 'r1')]],
    ['two runs name the prompt', thread([run(1, 'r1', PLOT), run(2, 'r1', PLOT)]), [prompt('m1', 'r1'), back('m2:c1:0', PLOT)]]
  ]) assert.deepEqual(saidBy(recordFiles(items, chat)).filter(Boolean), [], why)
  // A steer is part of the turn it steers, and a prompt that carried two replies starts one turn.
  const steered = [prompt('m1', 'r1'), { ...prompt('m1:1', 'r1'), text: 'Second' }, { kind: 'user', id: 'm2', at: 2, steer: true, text: 'Faster' }, back('m3:c1:0', PLOT)]
  assert.deepEqual(saidBy(recordFiles(thread(one), steered)), ['m3:c1:0'])
})
