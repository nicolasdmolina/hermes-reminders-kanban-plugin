// Slash commands in the task popup's box (task chat parity, ticket 08): the regular Hermes chat
// composer's slash drawer and its rules (0.23.6, apps/desktop/src/app/chat/composer), for the
// commands the task's chat offers here. Pure: task-link/useSlashMenu.js holds the drawer's state
// and ChatSay.jsx runs what is sent.
// Contract: reminders_kanban/api/chat-commands-contract.md.

import { linkFailure } from './task-link.js'

/** Hermes' rule for a command at the start of the box (SLASH_COMMAND_RE): `/etc/hosts` is not one. */
export const SLASH_COMMAND_RE = /^\/[^\s/]*(?:\s|$)/

// Hermes' words where its box says the same thing.
export const WITH_FILES = 'Slash commands cannot be combined with attachments. Remove the attachment or send the command separately.'
export const UNKNOWN = name => `Unknown command: /${name} (use /help)`

/**
 * The drawer's query while the box holds a command's name and nothing after it, else null. The
 * host closes its drawer once a space starts the command's words, for every command this popup
 * offers (none has options to pick).
 */
export function slashQuery(text) {
  const found = /^\/([^\s/]*)$/.exec(typeof text === 'string' ? text : '')
  return found ? found[1] : null
}

/** `{ name, words }` of a command at the start of `text`, the name lowercased, or null. */
export function slashCommand(text) {
  const typed = typeof text === 'string' ? text.trim() : ''
  if (!SLASH_COMMAND_RE.test(typed)) return null
  const name = /^\/([^\s/]*)/.exec(typed)[1]
  return { name: name.toLowerCase(), words: typed.slice(name.length + 1).trim() }
}

/**
 * What Enter (or the send button) does with the box: null for a message, else `{ kind: 'run',
 * text }` (the command as typed, trimmed) or `{ kind: 'notice', text }` that keeps the box as it
 * is. attached: how many files the box holds; a command never goes out with them, as in Hermes.
 */
export function slashSubmit(text, { attached = 0 } = {}) {
  const command = slashCommand(text)
  if (!command) return null
  if (attached > 0) return { kind: 'notice', text: WITH_FILES }
  if (!command.name) return { kind: 'notice', text: 'Type a command after the slash.' }
  return { kind: 'run', text: text.trim() }
}

const pruned = skill => skill.origin === 'bundled' && !skill.usage

/**
 * The drawer's rows for the query (no slash), flat, each `{ kind, name, about, aliases, group }`,
 * where `group` heads the rows that share it. A bare slash browses as Hermes' drawer does: the commands
 * under Hermes' categories, then the skills most used first, leaving out bundled skills nobody
 * used (pruneUnusedBuiltins). Typed, the matches come under Commands, then Skills: a name or alias
 * that is the query, then names, then aliases starting with it, then names holding it. An alias
 * finds its command, which the row names.
 */
export function slashItems(menu, query = '') {
  if (!menu) return []
  const q = String(query).toLowerCase()
  const commands = (menu.commands ?? []).map(command => ({ kind: 'command', name: command.name, about: command.about ?? '', aliases: command.aliases ?? [], group: command.category || 'Commands' }))
  const skills = (menu.skills ?? []).map(skill => ({ kind: 'skill', name: skill.name, about: skill.about ?? '', aliases: [], group: 'Skills', usage: skill.usage, origin: skill.origin }))
  const row = ({ usage: _, origin: __, ...item }) => item
  if (!q) return [...commands, ...skills.filter(skill => !pruned(skill))].map(row)
  const rank = item => {
    const names = [item.name, ...item.aliases].map(name => name.toLowerCase())
    if (names.includes(q)) return 0
    if (names[0].startsWith(q)) return 1
    if (names.slice(1).some(name => name.startsWith(q))) return 2
    if (names[0].includes(q)) return 3
    return null
  }
  const ranked = (items, group) =>
    items
      .map((item, at) => ({ item, at, rank: rank(item) }))
      .filter(entry => entry.rank !== null)
      .sort((a, b) => a.rank - b.rank || a.at - b.at)
      .map(entry => row({ ...entry.item, group }))
  return [...ranked(commands, 'Commands'), ...ranked(skills, 'Skills')]
}

/** A name as Hermes matches it (normalize_command_name): any case, `_` for `-`. */
const fold = name => String(name).replace(/^\//, '').trimEnd().toLowerCase().replaceAll('_', '-')

/**
 * The names Hermes has for the chat (the menu's `known`) that no row here lists, by its name or
 * an alias: the commands that stay in Hermes, /model, retired names. Hermes' drawer lists each of
 * these as its own row, so acceptIndex treats one typed whole as typed.
 */
export function unlisted(menu) {
  const listed = new Set([...(menu?.commands ?? []).flatMap(command => [command.name, ...(command.aliases ?? [])]), ...(menu?.skills ?? []).map(skill => skill.name)].map(fold))
  return (menu?.known ?? []).filter(name => !listed.has(fold(name)))
}

/**
 * Which row Enter or Space takes (the host's implicitSlashAcceptIndex): one the person moved to
 * with the arrows; else, for a typed query, the row it names exactly (by its name, then by an
 * alias: /ctx is /context's, never a longer /ctx-check), the highlighted row while its name
 * starts with the query, or the only row whose name does. Else null, and the key does what it
 * does without a drawer.
 * known: the names Hermes has for the chat that this drawer does not list (unlisted). Hermes'
 * drawer lists them, so one typed whole is its own exact row there; here it takes no row: Enter
 * sends it as typed, never a longer row it starts (/model, not /model-audit).
 */
export function acceptIndex(query, items, active, explicit, known = []) {
  if (explicit) return items[active] ? active : null
  const token = fold(query)
  if (!token) return null
  const names = items.map(item => fold(item.name))
  const exact = names.indexOf(token)
  if (exact >= 0) return exact
  const alias = items.findIndex(item => (item.aliases ?? []).some(name => fold(name) === token))
  if (alias >= 0) return alias
  if (known.some(name => fold(name) === token)) return null
  if (names[active]?.startsWith(token)) return active
  const hits = names.flatMap((name, at) => (name.startsWith(token) ? [at] : []))
  return hits.length === 1 ? hits[0] : null
}

/**
 * The row a key takes from the open drawer (the host's acceptsTriggerCompletion): Tab the
 * highlighted one; Enter and Space as acceptIndex says, Space only for a typed query. Else null.
 */
export function acceptedBy(key, { query, items, active, explicit, known = [] }) {
  if (key === 'Tab') return items[active] ? active : null
  if (key === 'Enter' || (key === ' ' && query.trim())) return acceptIndex(query, items, active, explicit, known)
  return null
}

/** What a pick puts in the box: the command and a space, ready for its words or Enter. */
export const completion = item => `/${item.name} `

/**
 * /help's text, as Hermes prints its command list (renderCommandsCatalog): each category's
 * commands, the skills' count, and Hermes' warning about its list.
 */
export function helpText(menu) {
  const sections = []
  for (const command of menu?.commands ?? []) {
    const name = command.category || 'Commands'
    if (sections.at(-1)?.name !== name) sections.push({ name, rows: [] })
    sections.at(-1).rows.push(`  ${`/${command.name}`.padEnd(18)} ${command.about ?? ''}`.trimEnd())
  }
  const body = sections.map(section => [`${section.name}:`, ...section.rows].join('\n'))
  const tail = []
  const skills = menu?.skills?.length ?? 0
  if (skills) tail.push(`${skills} skill commands available.`)
  if (menu?.warning) tail.push(`warning: ${menu.warning}`)
  if (tail.length) body.push(tail.join('\n'))
  return body.join('\n\n') || 'No commands available.'
}

// What a refusal says, the draft staying in the box.
const REFUSED = {
  invalid: "That command can't run here.",
  no_chat: "This task doesn't have a Hermes chat yet.",
  moved: 'This task has a different chat now. Nothing ran.',
  closed: 'This task is closed, so nothing was sent.',
  gone: 'This chat was deleted in Hermes.',
  unavailable: "Couldn't reach Hermes. Nothing ran.",
  unconfirmed: "Hermes didn't answer. It may have run.",
  not_yet: 'Hermes is still starting. Try again in a moment.',
  full: "Hermes' queue is full. Nothing was sent.",
  sign_in: 'You were signed out.',
  backend_missing: "Couldn't reach Hermes. Nothing ran."
}

/**
 * What a run's answer (or the error it failed with) does in the popup:
 * - `{ kind: 'output', command, text }`: Hermes' answer, shown above the box; the box empties.
 * - `{ kind: 'popup', command, run, words, menu? }`: the popup's own command (`run`): /queue and
 *   /steer send their `words` from the box.
 * - `{ kind: 'hermes', command, text? }`: it runs in Hermes; the popup offers to open the chat.
 * - `{ kind: 'notice', text }`: nothing ran, or it may have, in words; the box keeps the command.
 */
export function commandOutcome(response, error = null) {
  if (error) {
    const { reason, rejected } = linkFailure(error)
    if (reason === 'superseded') return null
    if (rejected && reason !== 'sign_in') return { kind: 'notice', text: REFUSED.unavailable }
    return { kind: 'notice', text: reason === 'sign_in' ? REFUSED.sign_in : REFUSED.unconfirmed }
  }
  if (response?.status === 'ran') {
    if (response.kind === 'unknown') return { kind: 'notice', text: UNKNOWN(response.command.slice(1)) }
    return response.kind === 'output' || response.kind === 'popup' || response.kind === 'hermes'
      ? { ...response, kind: response.kind }
      : { kind: 'notice', text: REFUSED.unavailable }
  }
  const reason = response?.status === 'refused' ? response.reason : (response?.status ?? 'unavailable')
  if (reason === 'failed') return { kind: 'notice', text: response.message || "Hermes couldn't run that command." }
  if (reason === 'conflict') return { kind: 'notice', text: 'That was sent once already with other words. Try again.' }
  return { kind: 'notice', text: REFUSED[reason] ?? REFUSED.unavailable }
}
