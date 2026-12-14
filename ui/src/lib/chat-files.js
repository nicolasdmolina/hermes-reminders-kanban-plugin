// File paths in a chat message (task-chat-parity ticket 03). The backend says where each path
// sits in the message (`entry.files`); the page turns those places into links and reads one
// file's preview by task link, message and index, never by path. Pure: no host imports.
// Contract: reminders_kanban/api/chat-files-contract.md.
import { previewBody } from './result-files.js'
import { chatPath, classifyLinkError } from './task-link.js'

// A file link's target: a fragment, so no renderer takes it for a page or a file of its own. It
// carries a key made when the page loads. A message cannot know the key, so a link it writes in
// this shape itself (`[Appendix](#rk-file-0)`) is never a file link. The key shows in every link
// the page draws, though, so a message that does hold it is never linked at all (`writesKey`), and
// the popup counts the links the host drew against the places it made (lib/drawn-files.js).
const KEY = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(8)), byte => byte.toString(16).padStart(2, '0')).join('')
/** What every file link's target starts with; its index follows. */
export const FILE_FRAGMENT = `#rk-file-${KEY}-`
/** The selector for a file link inside a rendered message. */
export const FILE_LINK = `a[href^="${FILE_FRAGMENT}"]`
/** The target of the link to the file at `index`. */
export const fileHref = index => `${FILE_FRAGMENT}${index}`

/** The index a file link names, or null for every other link. */
export function fileOf(href) {
  const value = String(href ?? '')
  const index = value.startsWith(FILE_FRAGMENT) ? value.slice(FILE_FRAGMENT.length) : ''
  return /^\d+$/.test(index) ? Number(index) : null
}

// What a place holds: the label itself (a bare path, a code span); a whole Markdown link or
// picture with that label and the file as its target; a picture with no words, or a `MEDIA:` tag
// and its path to the last character, either of them shown by the file's name.
const aims = (written, from, file) => written.endsWith(')') && written.slice(from).includes(file.token)
const holds = (written, file) => {
  if (written === file.label) return true
  for (const opens of [`[${file.label}](`, `![${file.label}](`]) if (written.startsWith(opens)) return aims(written, opens.length, file)
  if (file.label !== file.name) return false
  const wordless = /^!\[\s*\]\(/.exec(written)
  return wordless ? aims(written, wordless[0].length, file) : /^MEDIA:[ \t]*/.test(written) && written.replace(/^MEDIA:[ \t]*/, '') === file.token
}
const fits = (text, file, from) =>
  Number.isInteger(file?.start) &&
  Number.isInteger(file.end) &&
  Number.isInteger(file.index) &&
  file.index >= 0 &&
  file.start >= from &&
  file.end > file.start &&
  file.end <= text.length &&
  typeof file.label === 'string' &&
  Boolean(file.label) &&
  typeof file.token === 'string' &&
  Boolean(file.token) &&
  holds(text.slice(file.start, file.end), file)

// The link a place becomes. A name written over two lines is one line in it: the browser page
// reads a message a line at a time, and Markdown shows the break as a space anyway.
// Whether the text holds this page's key, as written or as Markdown reads a link's target: with
// its numbered character references decoded (no named one spells a letter or a digit of the key).
const REFERENCE = /&#(?:x([0-9a-f]{1,6})|(\d{1,7}));?/gi
const decoded = text => text.replace(REFERENCE, (written, hex, decimal) => {
  const code = parseInt(hex ?? decimal, hex ? 16 : 10)
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : written
})
// Hermes drops some characters before it reads the Markdown: a citation mark, stray backticks, a
// search citation (apps/desktop/src/lib/markdown-preprocess.ts; reminders_kanban/chat_preview/
// files.py holds the same list). A key written around them is whole again when the link is drawn.
const DROPPED = /`+(?:\s*`+)*|\[\d+(?:\s*,\s*\d+)*\]|\ue200(?:cite)?(?:\ue202?turn\d+search\d+)+\ue201?|citeturn\d+search\d+(?:turn\d+search\d+)*/g
// Dropped first and decoded after is the order the host works in; the other order costs nothing.
const writesKey = text => {
  const kept = text.replace(DROPPED, '')
  return [text, decoded(text), kept, decoded(kept), decoded(text).replace(DROPPED, '')].some(read => read.includes(KEY))
}

// A tag that ends the line it is on (`<p>`, `<hr>`) would cut the link in pieces, and the host
// would draw several: the link has a space in its place. Code in a label is left as it is.
// reminders_kanban/chat_preview/files.py (`shown`) holds the same rule.
const BLOCKS = /(`[^`\n]*`)|<\/?(?:p|details|summary|hr)[ \t]*>|<hr[ \t]*\/>/gi
/** A place's label as its link shows it. */
export const shownLabel = label => label.replace(BLOCKS, (tag, code) => code ?? ' ').trim()
// The tags a label may hold (reminders_kanban/chat_preview/files.py TAGS), and what marks its
// words up: neither is read out as part of a picture's description.
const TAGGED = /<\/?(?:br|hr|b|i|em|strong|u|s|code|kbd|sub|sup|p|details|summary)[ \t]*\/?>/gi
const MARKED = /[*~`]+|(^|[^A-Za-z0-9])_+|_+(?![A-Za-z0-9])/g
/**
 * What a picture's preview says it shows: the words the message gave it (a picture's
 * description, a link's label) as plain words. A file with no words of its own, and any file the
 * message did not show as a picture, is its name. A file the message names in several places is
 * described by the first place that gives it words (MessageFiles.jsx).
 */
export function pictureAlt(file) {
  if (!file.picture || file.label === file.name) return file.name
  const words = file.label
    .replace(TAGGED, tag => (/^<\/?(?:b|i|em|strong|u|s|code|kbd|sub|sup)[ \t]*>$/i.test(tag) ? '' : ' '))
    .replace(MARKED, (marks, before) => before ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  return words || file.name
}
const linked = file => `[${shownLabel(file.label).replace(/\s*\n\s*/g, ' ')}](${fileHref(file.index)})`
/** What a place shows where there is nothing to read its file from: its label, and no link. */
export const unlinked = file => file.label

/**
 * The message's Markdown with each place in `files` made a link to that file's index (or what
 * `shown(file)` gives). The text between the places is untouched. Returns null for a list that
 * does not fit the text (a place that no longer holds its path, places out of order) and for a
 * text that holds this page's key, which could write a file link of its own: then nothing was
 * rewritten, and the caller must not hand the text's own links to the host.
 */
export function linkFiles(text, files, shown = linked) {
  const source = String(text ?? '')
  if (!Array.isArray(files) || !files.length) return source
  if (writesKey(source)) return null
  let out = ''
  let at = 0
  for (const file of files) {
    if (!fits(source, file, at)) return null
    out += source.slice(at, file.start) + shown(file)
    at = file.end
  }
  return out + source.slice(at)
}

/** The route a chat file's preview reads. */
export function chatFilePath(dest, occurrence, entryId, index) {
  return chatPath(dest, occurrence, 'files', entryId, index)
}

const REFUSED = "Hermes isn't allowed to show this file."

/**
 * What an opened chat file shows, from the route's answer: `body` is the result files' preview
 * body (lib/result-files.js previewBody), or a notice saying why not. `path` is the file as
 * Hermes resolved it, for Open: only a file Hermes let through has one.
 */
export function chatFileView(response) {
  const status = response?.status
  const body =
    status === 'refused'
      ? { kind: 'notice', text: REFUSED, missing: false }
      : // An entry or index the chat no longer has is not a result's file: the plain words.
        previewBody(status === 'not_found' ? null : response)
  return { body, path: typeof response?.path === 'string' && response.path ? response.path : null }
}

/** What an opened chat file shows when its read failed, or null when a newer view replaced it. */
export function chatFileFailure(error) {
  return classifyLinkError(error) === 'superseded' ? null : chatFileView(null)
}

/**
 * A task record's thread (lib/task-link.js threadOf) with, for a run's question or result, the
 * chat entry that said it as `said`: the entry holds the message's file places, and the file
 * route reads by entry. The record names the board prompt each run sent (`request`) and the chat
 * names it on the message that starts that run's turn, so a run's words take the handback of
 * its own turn, of its own kind (a question, a result), that says the same words: when the turn
 * holds exactly one. Nothing else takes an entry: a comment (yours, Hermes' or anyone's), what
 * you typed in the chat, a run with no prompt on record or one two runs name, a prompt the chat
 * does not hold or holds in two turns, a result the chat cut short. Those are drawn with their
 * links off.
 */
export function recordFiles(items, entries) {
  const list = Array.isArray(entries) ? entries : []
  const starts = (entry, request) => entry.kind === 'user' && entry.request === request
  // A run's turn: from its prompt to the next message of yours. A steer is part of the turn.
  const turn = request => {
    const from = list.findIndex(entry => starts(entry, request))
    if (from === -1) return []
    let to = from + 1
    while (to < list.length && (list[to].kind !== 'user' || list[to].steer || starts(list[to], request))) to++
    return list.slice(to).some(entry => starts(entry, request)) ? [] : list.slice(from, to)
  }
  const named = request => items.filter(item => item.type === 'hermes' && item.request === request).length
  return items.map(item => {
    if (item.type !== 'hermes' || !item.request || named(item.request) !== 1) return item
    const text = String(item.text ?? '').trim()
    const said = turn(item.request).filter(entry => entry.kind === 'handback' && Boolean(entry.ask) === (item.kind === 'question') && entry.text === text)
    return said.length === 1 ? { ...item, said: said[0] } : item
  })
}
