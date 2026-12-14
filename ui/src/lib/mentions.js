// @ references in the task popup's box (task chat parity, ticket 10): the regular Hermes chat's
// `@` list (apps/desktop/src/app/chat/composer: text-utils.ts detectTrigger, use-at-completions.ts,
// use-composer-trigger.ts, trigger-popover.tsx, and directive-text.tsx's formatter), read as pure
// decisions so they are tested without a browser. task-link/Mentions.jsx carries them out.
// The box is plain text, so a picked reference stays its text (`@file:notes.md`), never a chip;
// Hermes reads it when the message runs, as it reads one typed by hand.

// An `@` word ends at the caret: at the start or after a space, up to the next space or `@`.
const AT_WORD = /(?:^|\s)(@)([^\s@]*)$/
// One opened with a quote (`` @`Trip Plans/ ``, `@file:"my no`) runs to the caret, spaces and
// all, until the quote closes: Tab into a folder named with a space opens one.
const AT_QUOTED = /(?:^|\s)@((?:file|folder):)?(?:`([^`\n@]*)|"([^"\n@]*)|'([^'\n@]*))$/
const QUOTES = ['`', '"', "'"]
const SCOPES = ['file', 'folder', 'url', 'image', 'tool', 'git']
const SCOPED = new RegExp(`^(${SCOPES.join('|')}):(.*)$`)
const KIND = /^@(file|folder|url|image|tool|git):(.*)$/s

/**
 * The `@` word the caret ends, or null: { start, query (after `@`), scope (file, folder…, when
 * typed), value (after the scope), length (with the `@`) }. A word inside a quote it opened has
 * the quote too ({ quote }); its query and value are without it, as Hermes is asked.
 */
export function mentionAt(text, caret) {
  if (typeof text !== 'string' || !Number.isInteger(caret)) return null
  const quoted = AT_QUOTED.exec(text.slice(0, caret))
  if (quoted) {
    const [, scoped = '', ...values] = quoted
    const at = values.findIndex(value => value !== undefined)
    const value = values[at]
    const length = 2 + scoped.length + value.length
    return { start: caret - length, query: `${scoped}${value}`, scope: scoped ? scoped.slice(0, -1) : null, value, length, quote: QUOTES[at] }
  }
  const found = AT_WORD.exec(text.slice(0, caret))
  if (!found) return null
  const query = found[2]
  const scoped = SCOPED.exec(query)
  return { start: caret - query.length - 1, query, scope: scoped ? scoped[1] : null, value: scoped ? scoped[2] : query, length: query.length + 1 }
}

/** The word Hermes is asked about: a bare kind (`@file`) asks for that kind's list (`@file:`). */
export const askedWord = query => (SCOPES.includes(query) ? `@${query}:` : `@${query}`)

// The host's starter rows, shown when Hermes lists nothing for the word.
const STARTER_META = {
  file: 'Attach a file reference',
  folder: 'Attach a folder reference',
  url: 'Attach a URL reference',
  image: 'Attach an image reference',
  tool: 'Attach a tool reference',
  git: 'Attach git context'
}

export function starters(query) {
  const typed = (query ?? '').trim().toLowerCase()
  return SCOPES.filter(kind => !typed || kind.startsWith(typed)).map(kind => ({ text: `@${kind}:`, display: `@${kind}:`, meta: STARTER_META[kind] }))
}

/** A path's name as the host's chip says it: no leading `./`; a web address without `www.`. */
function shown(kind, value) {
  if (kind === 'url') {
    try {
      const { hostname, pathname, search } = new URL(value)
      return `${hostname.replace(/^www\./i, '')}${`${pathname}${search}`.replace(/\/$/, '')}` || value
    } catch {
      return value
    }
  }
  return value.replace(/^\.\//, '') || value
}

/**
 * Hermes' rows ({ text, display, meta }) as the list shows them: { text, kind (file, folder,
 * url, image, tool, git, diff, staged or other: its icon), value (after `kind:`), display, meta }.
 */
export function rowOf(item) {
  const typed = KIND.exec(item.text)
  if (typed) {
    const [, kind, value] = typed
    return { text: item.text, kind, value, display: value ? shown(kind, value) : item.display || `@${kind}:`, meta: item.meta || '' }
  }
  const kind = item.text.startsWith('@diff') ? 'diff' : item.text.startsWith('@staged') ? 'staged' : 'other'
  return { text: item.text, kind, value: '', display: item.display || item.text, meta: item.meta || '' }
}

/** The list for a word: Hermes' rows, or the starters when it listed none. */
export const rowsFor = (query, items) => (items?.length ? items : starters(query)).map(rowOf)

/** A value as a reference holds it: quoted in the first quote it lacks when it has a space or bracket. */
export function quotedValue(value) {
  if (!/[\s()[\]{}<>"'`]/.test(value)) return value
  for (const quote of ['`', '"', "'"]) if (!value.includes(quote)) return `${quote}${value}${quote}`
  return value
}

/** What a picked row puts in the box. A starter (`@file:`) is left open for the path. */
export function referenceText(row) {
  const typed = KIND.exec(row.text)
  if (!typed || !typed[2]) return row.text
  return `@${typed[1]}:${quotedValue(typed[2])}`
}

/** The quote a word opens for a path: the one it has open, else the first the path lacks. */
const openQuote = (mention, path) => (mention.quote && !path.includes(mention.quote) ? mention.quote : (QUOTES.find(quote => !path.includes(quote)) ?? ''))

/**
 * The box after a pick: { text, caret, open (the list stays open: a starter, or a folder Tab went
 * into) }. Tab on a folder goes into it, as `@<the typed scope><path>/`, inside an open quote
 * when the path has a space or bracket or the word had one, so the next name still completes;
 * anything else is put in with a space after it, unless one already follows. The quote that
 * closes the word just after the caret is the word's own: the reference, quoted as it needs,
 * takes its place, and Tab keeps it after the caret.
 */
export function picked(text, mention, row, { into = false } = {}) {
  const before = text.slice(0, mention.start)
  const rest = text.slice(mention.start + mention.length)
  if (into && row.kind === 'folder' && row.value) {
    const path = row.value.endsWith('/') ? row.value : `${row.value}/`
    const quote = mention.quote || quotedValue(path) !== path ? openQuote(mention, path) : ''
    const word = `@${mention.scope ? `${mention.scope}:` : ''}${quote}${path}`
    const suffix = mention.quote && rest.startsWith(mention.quote) ? quote + rest.slice(1) : rest
    return { text: `${before}${word}${suffix}`, caret: before.length + word.length, open: true }
  }
  const after = mention.quote && rest.startsWith(mention.quote) ? rest.slice(1) : rest
  const reference = referenceText(row)
  const open = reference.endsWith(':')
  const word = open || /^\s/.test(after) ? reference : `${reference} `
  return { text: `${before}${word}${after}`, caret: before.length + word.length, open }
}

/**
 * Backspace at the end of a path goes up one folder (`a/b/` to `a/`), and from an empty scope
 * back to `@`, as Tab goes down one: { text, caret }, or null where Backspace deletes a letter.
 * Inside a quote the parent keeps it; at the top the quote goes too (`` @`Trip Plans/ `` to `@`).
 */
export function climbed(text, mention) {
  const scope = mention.scope ? `${mention.scope}:` : ''
  if (mention.quote && !mention.value) return null
  if (!mention.value.includes('/') && !scope) return null
  const trimmed = mention.value.replace(/\/$/, '')
  const parent = trimmed.slice(0, trimmed.lastIndexOf('/') + 1)
  const word = `@${mention.value ? `${scope}${parent && mention.quote ? mention.quote : ''}${parent}` : ''}`
  const before = text.slice(0, mention.start)
  return { text: `${before}${word}${text.slice(mention.start + mention.length)}`, caret: before.length + word.length }
}

/**
 * What a key does while the list is open, or null to leave it to the box:
 * - { do: 'move', by }: Down and Up, round the list.
 * - { do: 'pick', into }: Enter takes the row; Tab takes it too, and goes into a folder.
 * - { do: 'wait' }: Enter or Tab while the word's rows are still coming. The rows on screen, if
 *   any, are an earlier word's: neither takes one, nor sends, and the caret stays in the box.
 * - { do: 'climb' }: Backspace at the end of the word.
 * - { do: 'close' }: Escape.
 * state: { rows, loading, atEnd (the caret ends the word with nothing selected) }.
 */
export function listKey(event, { rows = [], loading = false, atEnd = true } = {}) {
  if (event.nativeEvent?.isComposing || event.isComposing || event.keyCode === 229) return null
  const chord = Boolean(event.metaKey || event.ctrlKey || event.altKey)
  if (event.key === 'Escape') return { do: 'close' }
  if (loading && ((event.key === 'Tab' && !chord && !event.shiftKey) || (event.key === 'Enter' && !event.shiftKey && !event.altKey))) return { do: 'wait' }
  if (!rows.length) return null
  if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !chord && !event.shiftKey) return { do: 'move', by: event.key === 'ArrowDown' ? 1 : -1 }
  if (event.key === 'Tab' && !chord && !event.shiftKey) return { do: 'pick', into: true }
  if (event.key === 'Enter' && !event.shiftKey && !event.altKey) return { do: 'pick', into: false }
  if (event.key === 'Backspace' && !event.metaKey && !event.altKey && atEnd) return { do: 'climb' }
  return null
}

/** The highlighted row after a move, round the list. */
export const moved = (active, by, count) => (count ? (((active + by) % count) + count) % count : 0)

// The host's English for the list (t.composer).
export const MENTION_ENGLISH = {
  lookupLoading: 'Looking up…',
  lookupNoMatches: 'No matches.',
  lookupTry: 'Try',
  lookupOr: 'or'
}

// The host's group names for a scoped list (reference-kinds.ts REFERENCE_STYLES labels).
export const SCOPE_LABELS = { file: 'Files', folder: 'Folders', url: 'Links', image: 'Images', tool: 'Tools', git: 'Git' }

// Each kind's icon, as the host's list draws it (reference-kinds.ts codicons).
export const KIND_ICONS = {
  file: 'file',
  folder: 'folder',
  url: 'globe',
  image: 'file-media',
  tool: 'tools',
  git: 'git-branch',
  diff: 'diff',
  staged: 'diff-added',
  other: 'symbol-misc'
}
