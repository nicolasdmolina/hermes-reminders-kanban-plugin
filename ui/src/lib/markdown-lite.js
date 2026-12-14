// The few Markdown shapes a Hermes result uses, for the browser task page, which has no Markdown
// renderer: headings, bullet and numbered lists and the lists indented under their items, code
// fences, tables, and bold, italic, inline code and links inside a line. Pure: no host imports.
// Anything else stays as the text it is.
import { FILE_FRAGMENT } from './chat-files.js'
import { linkParts } from './task-link.js'

// Inline code: a run of backticks up to the next run of the same length, so ``a ` b`` holds a
// backtick. A run with no such run after it is plain text.
const CODE = /(?<!`)(?<ticks>`+)(?!`)[^\n]*?(?<!`)\k<ticks>(?!`)/
// Bold, then italic. Marks hug their text (no space just inside), and italic also needs word edges
// and a letter or digit first, so a file glob (*.test.js), a product (a*b*c) or Python's *args and
// **kwargs keep their stars.
// A file a chat message names (lib/chat-files.js linkFiles): a link to this page's own file
// fragment and an index, whose label is the Markdown as written: a code span, brackets nested
// once. No other fragment link gains a meaning, one in the same shape without the key included.
const TARGET = String.raw`\(${FILE_FRAGMENT}\d+\)`
const FILE = new RegExp(String.raw`\[(?<label>(?:\`[^\`\n]*\`|\[(?:\`[^\`\n]*\`|[^\]\[\`\n])*\]|[^\]\[\`\n])+)\]\((?<file>${FILE_FRAGMENT}\d+)\)`)
const FILES = new RegExp(FILE.source, 'g')
// Italic may also start on a file link, so a path in italics keeps both.
const EMPHASIS = new RegExp(String.raw`\*\*[^*\s](?:[^*\n]*[^*\s])?\*\*|(?<![\w*])\*(?:[A-Za-z0-9]|\[(?=[^\]\n]*\]${TARGET}))(?:[^*\n]*[^*\s])?\*(?![\w*])`)
const INLINE = new RegExp(`${FILE.source}|${CODE.source}|${EMPHASIS.source}`, 'g')
const fileSpan = (label, href, style) => {
  const code = /^`([^`]*)`$/.exec(label)
  return code ? { href, label: code[1], code: true, ...style } : { href, label, ...style }
}

/** One line of text as spans: { text } | { code } | { href, label }, each with bold or italic set
 *  when it sits inside those marks. Marks are split first, so a link inside bold stays one link.
 *  A file link whose label is a code span has `code: true` and the code as its label. */
export function inlineSpans(text) {
  const spans = []
  const links = (piece, style) => {
    for (const part of linkParts(piece)) {
      if (typeof part === 'string') {
        if (part) spans.push({ text: part, ...style })
      } else spans.push({ href: part.href, label: part.label, ...style })
    }
  }
  const plain = (piece, style) => {
    let from = 0
    for (const found of piece.matchAll(FILES)) {
      links(piece.slice(from, found.index), style)
      spans.push(fileSpan(found.groups.label, found.groups.file, style))
      from = found.index + found[0].length
    }
    links(piece.slice(from), style)
  }
  // Only what the pattern itself matched is a mark; the text between matches is never guessed at
  // from its first and last characters.
  const source = String(text ?? '')
  let at = 0
  for (const match of source.matchAll(INLINE)) {
    if (match.index > at) plain(source.slice(at, match.index), {})
    const piece = match[0]
    // The code between its runs; a space just inside each run only keeps a backtick off the run.
    const ticks = match.groups.ticks?.length
    if (match.groups.file) spans.push(fileSpan(match.groups.label, match.groups.file, {}))
    else if (ticks) spans.push({ code: piece.slice(ticks, -ticks).replace(/^ (.*\S.*) $/, '$1') })
    else if (piece.startsWith('**')) plain(piece.slice(2, -2), { bold: true })
    else plain(piece.slice(1, -1), { italic: true })
    at = match.index + piece.length
  }
  if (at < source.length) plain(source.slice(at), {})
  return spans
}

const HEADING = /^#{1,6}\s+(.*)$/
// A list line: its indent, its number when it is a numbered one, its text.
const LIST = /^(\s*)(?:[-*•]|(\d+)[.)])\s+(.*)$/
const TABLE = /^\s*\|.*\|\s*$/
// A header rule: only dashes, colons, pipes and spaces, with a dash and a pipe (|---|:-:| or --- | ---).
const RULE = /^(?=.*-)(?=.*\|)[\s|:-]+$/

// A row's cells: the outer pipes dropped, split on every pipe that is neither escaped nor inside
// inline code (`grep foo | sort` is one cell's text). Those pipes sit out the split as NUL.
const KEPT = new RegExp(`${CODE.source}|${/\\\|/.source}`, 'g')
const cells = line =>
  line
    .trim()
    .replace(KEPT, kept => kept.replaceAll('|', '\0'))
    .replace(/^\||\|$/g, '')
    .split('|')
    .map(cell => cell.trim().replace(/\\?\0/g, '|'))
// A row as wide as the header: a short one is padded, and a long one keeps the words of its extra
// cells in its last column, so a row never loses text.
const fit = (row, width) => [...Array.from({ length: width - 1 }, (_, at) => row[at] ?? ''), row.slice(width - 1).filter(Boolean).join(' | ')]
// How a rule cell lines its column up (null: the default), or undefined when it is not a rule cell.
const alignOf = cell => (!/^:?-+:?$/.test(cell) ? undefined : !cell.endsWith(':') ? null : cell.startsWith(':') ? 'center' : 'right')

/** Piped lines as a table when the second is a rule as wide as the header; rows are fitted
 *  to the header. Anything else stays the text it is, without its rule. */
function tableBlock(lines) {
  const [head, rule, ...rows] = lines.map(cells)
  const align = rule?.map(alignOf)
  if (align?.length !== head.length || align.includes(undefined)) return { type: 'pre', text: lines.filter(line => !RULE.test(line)).join('\n') }
  return { type: 'table', head, align, rows: rows.map(row => fit(row, head.length)) }
}
// A line with a pipe heads a table only when its rule sits right under it, as wide as it is, so a
// sentence with a pipe in it never becomes one.
const heads = (line, next) => line.includes('|') && RULE.test(next ?? '') && tableBlock([line, next]).type === 'table'

// A code fence, read as the backend reads one (reminders_kanban/chat_preview/files.py _prose), so
// a path it linked as prose is never drawn here as code: three or more backticks or tildes, at
// the start of a line, a quote or a list item, and for backticks no backtick after the run. It
// ends on a line that is only a run of the same mark, at least as long.
const FENCE = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/
const opens = line => {
  const found = FENCE.exec(line)
  return found && !(found[1][0] === '`' && found[2].includes('`')) ? found[1] : null
}
const closes = (line, mark) => {
  const body = line.replace(/^[ \t>]+/, '')
  return body.startsWith(mark) && /^[ \t]*$/.test(body.replaceAll(mark[0], ''))
}

/** Blocks: { type: 'p' | 'h', text } | { type: 'ul', items } | { type: 'ol', start, items } |
 *  { type: 'pre', text } | { type: 'table', head, align, rows }. A numbered list keeps its first
 *  number, so one that resumes after a code block or a paragraph goes on counting. An item is its
 *  text, with any text indented under it; a list indented two or more spaces under an item
 *  follows it in `items` as a list block, and text indented under the item after such a list
 *  follows as a `p` block. */
export function markdownBlocks(source) {
  const blocks = []
  let paragraph = []
  let fence = null
  let table = null
  // The lists the next list line can still join, outermost first: { indent, block }.
  let open = []
  const flush = () => {
    if (paragraph.length) blocks.push({ type: 'p', text: paragraph.join('\n') })
    paragraph = []
    if (table?.length) blocks.push(tableBlock(table))
    table = null
  }
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n')
  for (const [at, line] of lines.entries()) {
    if (fence) {
      if (closes(line, fence.mark)) {
        blocks.push({ type: 'pre', text: fence.lines.join('\n') })
        fence = null
      } else fence.lines.push(line)
      continue
    }
    const mark = opens(line)
    if (mark) {
      flush()
      fence = { mark, lines: [] }
      continue
    }
    // A heading or a list marker starts its own block, whatever pipes the line holds; a rule of
    // bare dashes (- | -) right under a header is that header's rule, not a bullet. Any other
    // line is a table row when it has outer pipes or heads a table; under a table also when it
    // was cut before its last pipe, and under a header rule when it dropped its outer pipes.
    const heading = HEADING.exec(line)
    const listed = table?.length === 1 && RULE.test(line) ? null : LIST.exec(line)
    const row = table ? /^\s*\|/.test(line) || (line.includes('|') && RULE.test(table[1] ?? line)) : TABLE.test(line) || heads(line, lines[at + 1])
    if (!heading && !listed && row) {
      if (!table) {
        flush()
        table = []
      }
      // A preview cut right after a row ends the whole text with the cut's own mark, tight
      // against that row's last pipe. It is no cell: it shows after the table, so a table that
      // was cut short does not look whole. An ellipsis anywhere else is a cell's own text.
      const cut = at === lines.length - 1 && /\|…$/.test(line)
      table.push((cut ? line.replace(/…$/, '') : line).trim())
      if (cut) {
        flush()
        blocks.push({ type: 'p', text: '…' })
      }
      continue
    }
    if (table) flush()
    if (!line.trim()) flush()
    else if (heading) {
      flush()
      blocks.push({ type: 'h', text: heading[1] })
    } else if (listed) {
      flush()
      // Anything but a list since the last list line ended every open list.
      if (blocks[blocks.length - 1] !== open[0]?.block) open = []
      const indent = listed[1].replace(/\t/g, '    ').length
      const type = listed[2] ? 'ol' : 'ul'
      while (open.length > 1 && indent < open[open.length - 1].indent) open.pop()
      const top = open[open.length - 1]
      const deeper = top && indent >= top.indent + 2
      if (!top || deeper || top.block.type !== type) {
        // The other kind of list at the same depth ends this one and starts its own.
        if (top && !deeper) open.pop()
        const block = type === 'ol' ? { type, start: Number(listed[2]), items: [] } : { type, items: [] }
        const parent = open[open.length - 1]
        ;(parent ? parent.block.items : blocks).push(block)
        open.push({ indent, block })
      }
      open[open.length - 1].block.items.push(listed[3])
    } else {
      // Text indented under a list item goes on with that item, so a list after it stays under
      // it: on the item's own text, or as the item's next paragraph once a list sits under it.
      // A blank line starts another paragraph.
      const indent = /^\s*/.exec(line)[0].replace(/\t/g, '    ').length
      const depth = paragraph.length || blocks[blocks.length - 1] !== open[0]?.block ? -1 : open.findLastIndex(list => indent >= list.indent + 2)
      const items = open[depth]?.block.items
      const last = items?.at(-1)
      if (!items) paragraph.push(line)
      else {
        open.length = depth + 1
        if (typeof last === 'string') items[items.length - 1] += `\n${line.trim()}`
        else if (last.type === 'p' && lines[at - 1].trim()) last.text += `\n${line.trim()}`
        else items.push({ type: 'p', text: line.trim() })
      }
    }
  }
  // An unclosed fence is still code.
  if (fence) blocks.push({ type: 'pre', text: fence.lines.join('\n') })
  flush()
  return blocks
}
