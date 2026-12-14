// What waits in a working task's chat, as the popup lists it above "Message Hermes" (task chat
// parity, slices 1, 2 and 5). Hermes' own queue (the chat read's `queue`, oldest first) is merged
// at render with the popup's outbox (its sends that no chat read has confirmed yet) and its steers
// (the ones no chat read has shown yet). A row's state is the server's word (`typed.CAN`): queued
// or steering. The popup adds its own for a send: sending (on its way), not_confirmed and
// not_sent. Pure; ChatSay.jsx owns the state.
// Contract: reminders_kanban/api/chat-messages-contract.md.

import { listed as attached, restoredFiles, rowOrder } from './attachments.js'
import { linkFailure } from './task-link.js'

// Every chat read and every send answer takes the next mark, so a read knows whether it was asked
// after an answer landed (and so already shows what that answer said).
let marks = 0
export const mark = () => ++marks

// The states a message waits in on the server (typed.CAN): only these list above the box.
const WAITING = ['queued', 'steering']

// Hermes does not show the prompt the task's attempt began with yet, so nothing from the popup
// goes into the chat (`not_yet`). Nothing was sent or kept: the same words can be sent again.
const STARTING = 'Hermes is still starting. Try again in a moment.'
// The refusals of a send that the row says in words, under "Not sent". `invalid` for a send with
// files is Hermes refusing one of them; `files_gone` is this window no longer having their bytes.
const SEND_REFUSED = { not_yet: STARTING, invalid: "Hermes couldn't take a file in it.", files_gone: 'Its files are gone. Remove it and add them again.' }

/**
 * The rows to list, oldest first: { key, id, text, phase, can, attachments?, turn?, note? }.
 * `attachments` ({ kind, name? }, files first) is what went with the words (ticket 07): the
 * server's, or for a send no read has confirmed, the box's own.
 * - A message Hermes has waiting: phase 'queued', `can` as the server says (Edit, Remove, and
 *   Steer only where Hermes would take it: the popup never guesses). A row offered Steer carries
 *   the `turn` the server offered it under, which the press sends back (`steerBody`).
 * - A message on its way into the running turn: phase 'steering', nothing to do. The server
 *   says so (`state: 'steering'`), or this popup just asked (`steers`).
 * - A steer whose answer was lost: phase 'not_confirmed', nothing to do. It may have gone in, and
 *   asking again could steer it into another turn (Hermes takes a repeat for a message back in
 *   its queue as a new steer), so the next chat read shows what became of it.
 * - A send on its way: phase 'sending', nothing to do yet.
 * - A send that may not have arrived ('not_confirmed') or was refused ('not_sent'): Retry posts
 *   the same key, Remove only drops it here. `note` says why in words where the refusal has
 *   them (Hermes is still starting).
 * A send that was answered lists as the message it was answered with while that waits. `removed`
 * holds the ids a Remove or an Edit took out, hidden until the read stops listing them.
 * - A steer Hermes answered with the message waiting again: phase 'queued', with the `can` that
 *   answer gave, over an older chat read, including one that still says `steering`.
 * queue: the chat read's waiting messages ({ id, key, text, state, can, attachments? }). outbox:
 * the popup's sends ({ key, text, files?, phase, message?, answered?, reason?, steer?, redirect? }; files: the
 * box's descriptors, lib/attachments.js; steer: the turn Steer from the box sends it into, { turn }). steers: this popup's steers by
 * message id ({ phase: 'steering' | 'not_confirmed' | 'queued', can?, turn?, answered? }).
 */
export function queueRows(queue, outbox, removed = [], steers = {}) {
  const gone = new Set(removed)
  const listed = (message, key = message.key ?? null, text = message.text) => {
    // Hermes' own answer to this popup's steer is newer than the read on screen (`steersAfter`
    // drops it at the first read asked after it), so it wins over a read that still says steering.
    const own = steers[message.id]
    const answered = own?.answered !== undefined && own.phase !== 'not_confirmed'
    const steer = !answered && message.state === 'steering' ? { phase: 'steering' } : own
    const turn = (steer ?? message).turn
    const carried = Array.isArray(message.attachments) && message.attachments.length ? { attachments: message.attachments } : {}
    return { key, id: message.id, text, phase: steer?.phase ?? message.state, can: steer ? (steer.can ?? []) : (message.can ?? []), ...carried, ...(turn ? { turn } : {}) }
  }
  const rows = []
  const keys = new Set()
  const ids = new Set()
  const add = (message, key = message.key ?? null, text = message.text) => {
    if (!WAITING.includes(message.state) || gone.has(message.id) || ids.has(message.id) || (key && keys.has(key))) return
    rows.push(listed(message, key, text))
    ids.add(message.id)
    if (key) keys.add(key)
  }
  for (const message of queue ?? []) add(message)
  for (const entry of outbox ?? []) {
    if (keys.has(entry.key)) continue
    if (entry.phase === 'sent') {
      if (entry.message) add(entry.message, entry.key, entry.message.text ?? entry.text)
    } else {
      const note = entry.phase === 'not_sent' ? SEND_REFUSED[entry.reason] : null
      const carried = entry.files?.length ? { attachments: attached(rowOrder(entry.files)) } : {}
      rows.push({ key: entry.key, id: null, text: entry.text, phase: entry.phase, can: entry.phase === 'sending' ? [] : ['retry', 'remove'], ...carried, ...(note ? { note } : {}) })
    }
  }
  return rows
}

// The row phases that will be sent with no one doing anything: only these are "Queued".
const SENDS = ['queued', 'sending', 'steering']

/**
 * The queue header's words. It counts the rows that will be sent, in the host's own words
 * (`queued`, host-copy.js). A row that will not be (not sent, not confirmed) is listed under the
 * same header and never counted as queued; with only such rows the header says how many were not
 * sent.
 */
export function queueLabel(rows, queued) {
  const sends = rows.filter(row => SENDS.includes(row.phase)).length
  return sends || !rows.length ? queued(sends) : `${rows.length} Not sent`
}

/** A row phase's secondary line, wherever the queue shows. */
export const ROW_STATES = {
  sending: 'Sending',
  steering: 'Steering',
  not_confirmed: 'Not confirmed',
  not_sent: 'Not sent'
}

/**
 * The outbox once a chat read lands. A send that was answered leaves it when the read was asked
 * after that answer: from then on the chat's own queue says whether it still waits. A send the
 * chat lists by its key leaves it whatever its answer said. One still on its way stays until its
 * answer. Unchanged, the same array comes back.
 * chat: the read ({ queue }). asked: the read's mark.
 */
export function outboxAfter(outbox, chat, asked) {
  const listed = new Set((chat?.queue ?? []).map(message => message.key).filter(Boolean))
  const kept = outbox.filter(entry => entry.phase === 'sending' || !(listed.has(entry.key) || (entry.phase === 'sent' && entry.answered < asked)))
  return kept.length === outbox.length ? outbox : kept
}

/**
 * What a send's answer (or its error) makes of its outbox row: { phase, message?, reason? }.
 * Only Hermes' own word is 'sent'. A send that may have reached it (no answer, or `unconfirmed`)
 * is 'not_confirmed'. A refusal, or a request turned away before the route ran (a sign-in wall,
 * an older backend), is 'not_sent': nothing was sent and nothing is on record. That includes
 * `not_yet` (Hermes does not show the task's own prompt yet), which the row says in words.
 * A Redirect Hermes took into the running turn is 'redirected': nothing waits, so its row goes.
 * One that went into the queue instead is answered 'sent', as any send (ticket 09).
 */
export function sendOutcome(response, error = null) {
  if (error) {
    const { rejected, reason } = linkFailure(error)
    return { phase: rejected ? 'not_sent' : 'not_confirmed', reason }
  }
  if (response?.status === 'sent' && response.message) return { phase: 'sent', message: response.message }
  if (response?.status === 'redirected' && response.redirect) return { phase: 'redirected' }
  const reason = response?.status === 'refused' ? response.reason : (response?.status ?? 'unavailable')
  return { phase: reason === 'unconfirmed' ? 'not_confirmed' : 'not_sent', reason }
}

/**
 * The Steers from the box a chat read can finish: a send no answer came for (or one Hermes
 * refused, then Retry, still unanswered) that kept its steer, whose message the read lists by the
 * send's key while it still waits. That listing is Hermes' receipt for the send: the steer goes
 * into the turn shown when Steer was pressed (entry.steer.turn), so one that ended since leaves
 * the message waiting. [{ id, key, turn }], in outbox order. A send Hermes answered steers from
 * its answer, and one still on its way waits for it.
 */
export function steersOwed(outbox, chat) {
  const waiting = new Map((chat?.queue ?? []).filter(message => message.key && message.state === 'queued').map(message => [message.key, message]))
  return outbox
    .filter(entry => entry.steer && entry.phase !== 'sent' && entry.phase !== 'sending' && waiting.has(entry.key))
    .map(entry => ({ id: waiting.get(entry.key).id, key: entry.key, turn: entry.steer.turn ?? null }))
}

/** What a send's outcome makes of its outbox row (`outboxWith`): null drops it. */
export const sendChange = (outcome, answered) => (outcome.phase === 'redirected' ? null : outcome.phase === 'sent' ? { phase: 'sent', message: outcome.message, answered } : { phase: outcome.phase, reason: outcome.reason })

/** A send's body. A Redirect (entry.redirect: { turn }) names the running turn its words go into,
 *  and Retry asks with the same key and turn, which never sends twice (ticket 09). */
export const sendBody = entry => ({ key: entry.key, text: entry.text, ...(entry.chat ? { chat: entry.chat } : {}), ...(entry.redirect ? { intent: 'redirect', turn: entry.redirect.turn ?? null } : {}) })

/**
 * The popup's steers once a chat read lands: one Hermes answered (or whose answer was lost) gives
 * way to the first read asked after that, which shows where the message is now. One still on its
 * way stays. Unchanged, the same object comes back.
 */
export function steersAfter(steers, asked) {
  const kept = Object.entries(steers).filter(([, steer]) => steer.answered === undefined || steer.answered >= asked)
  return kept.length === Object.keys(steers).length ? steers : Object.fromEntries(kept)
}

const STEER_REFUSED = {
  gone: 'That message is no longer waiting.',
  started: 'Hermes already started on that message.',
  not_now: "Hermes couldn't take it into this turn. It still waits.",
  waiting: 'Hermes needs your answer first. The message still waits.',
  idle: 'Nothing is running to steer into. It runs next.',
  unsupported: 'Only plain text can be steered.',
  not_yours: 'Only a message you sent can be steered.',
  closed: "This task isn't taking messages now.",
  not_yet: STARTING,
  sign_in: 'You were signed out.'
}

/**
 * What a Steer press sends: its own key, and the turn the row was offered Steer under. Hermes
 * cannot be told which turn a steer is for, so the server compares this with the turn running
 * then and sends nothing when they differ (a popup can show a row long after its turn ended).
 */
export const steerBody = (row, key) => ({ action: 'steer', key, turn: row.turn ?? null })

/**
 * What a steer's answer (or its error) makes of its row: { phase, can?, turn?, gone?, notice? }.
 * Hermes' own word is where its record shows the message right after (`message.state`), used at
 * once: 'steering'; 'queued' when the turn ended before taking it (it waits again, with the
 * answer's `can`); otherwise it is in the thread already (`gone`). No answer, or `unconfirmed`,
 * may have done it ('not_confirmed', until a chat read says). Anything else did not (phase null):
 * `notice` says why in plain words, and `gone` that the message no longer waits at all. A refusal
 * that says where the message waits now (`message`: the turn the row was shown under is over)
 * shows that at once too: 'queued', with what can be done there and the turn it is offered under.
 */
export function steerOutcome(response, error = null) {
  let reason
  if (error) {
    const failure = linkFailure(error)
    if (!failure.rejected) return { phase: 'not_confirmed' }
    reason = failure.reason
  } else if (response?.status === 'steering') {
    const state = response.message?.state ?? 'steering'
    if (state === 'steering') return { phase: 'steering' }
    if (state === 'queued') return { phase: 'queued', can: response.message.can ?? [], notice: STEER_REFUSED.not_now }
    return { phase: null, gone: true }
  } else reason = response?.status === 'refused' ? response.reason : response?.status
  if (reason === 'unconfirmed') return { phase: 'not_confirmed' }
  const notice = STEER_REFUSED[reason] ?? "Couldn't steer it. Try again."
  const now = response?.status === 'refused' ? response.message : null
  if (now?.state === 'queued') return { phase: 'queued', can: now.can ?? [], ...(now.turn ? { turn: now.turn } : {}), notice }
  return { phase: null, ...(reason === 'gone' ? { gone: true } : {}), notice }
}

const EDIT_REFUSED = {
  gone: 'That message is no longer waiting.',
  started: 'Hermes already started on that message.',
  steering: 'Hermes is already taking that message into this turn.',
  not_now: 'That message was on its way into the turn and waits again. Save the edit again.',
  unsupported: "That message can't be edited here.",
  not_yours: 'Only a message you sent can be edited.',
  closed: "This task isn't taking messages now.",
  not_yet: 'Hermes is still starting. Save the edit again in a moment.',
  sign_in: 'You were signed out.'
}

// The refusals that say this message cannot be edited any more. After any other (Hermes could not
// be reached, a sign-in wall) nothing was sent, and the same edit can be saved again.
const EDIT_OVER = ['gone', 'started', 'steering', 'unsupported', 'not_yours', 'closed']

/**
 * What an edit's answer (or its error) makes of it: { phase, message?, notice?, over?, gone?,
 * steering? }.
 * - 'edited': the server's word, with the message the edit made (at the back of the queue).
 * - 'not_confirmed': no answer, or `unconfirmed`. It may have saved: the same key and text again
 *   answers the message that edit made, and never makes a second one.
 * - 'refused': nothing changed. `notice` says why in plain words, `over` that the message can no
 *   longer be edited, `gone` that it no longer waits at all (it started, or it left the queue),
 *   and `steering` that Hermes is handing it to the running turn (it may yet wait again). Where
 *   the refusal carries the message as it is now, its state decides, whatever the reason names:
 *   Hermes refuses an edit of a message in transfer with the word it uses for one that started.
 */
export function editOutcome(response, error = null) {
  let reason
  if (error) {
    const failure = linkFailure(error)
    if (!failure.rejected) return { phase: 'not_confirmed' }
    reason = failure.reason
  } else if (response?.status === 'edited' && response.message) return { phase: 'edited', message: response.message }
  else reason = response?.status === 'refused' ? response.reason : response?.status
  if (reason === 'unconfirmed') return { phase: 'not_confirmed' }
  const now = response?.status === 'refused' ? (response.message ?? null) : null
  const state = now?.state ?? null
  if (state === 'steering') reason = 'steering'
  else if (state === 'queued' && (reason === 'started' || reason === 'steering')) reason = 'not_now'
  return {
    phase: 'refused',
    notice: EDIT_REFUSED[reason] ?? "Couldn't save the edit. Try again.",
    ...(EDIT_OVER.includes(reason) ? { over: true } : {}),
    ...(reason === 'gone' || reason === 'started' ? { gone: true } : {}),
    ...(reason === 'steering' ? { steering: true } : {})
  }
}

/** The outbox with this key's row changed (or dropped, for null). */
export function outboxWith(outbox, key, change) {
  return change === null ? outbox.filter(entry => entry.key !== key) : outbox.map(entry => (entry.key === key ? { ...entry, ...change } : entry))
}

// The names these states had before ticket 05, for an outbox kept by an older build.
const RENAMED = { failed: 'not_sent', unconfirmed: 'not_confirmed' }

/**
 * An outbox kept from before the popup closed, for this task only. A send whose answer it never
 * saw may have arrived ('not_confirmed', Retry), and an answered one waits only for the first
 * read (marks start again with the page).
 */
export function restoredOutbox(saved, taskId) {
  if (!Array.isArray(saved?.rows) || saved.taskId !== taskId) return []
  return saved.rows
    .filter(entry => entry && typeof entry.key === 'string' && typeof entry.text === 'string')
    .map(entry => (entry.files === undefined ? entry : { ...entry, files: restoredFiles(entry.files) }))
    .map(entry => (entry.phase === 'sending' ? { ...entry, phase: 'not_confirmed' } : entry.phase === 'sent' ? { ...entry, answered: 0 } : RENAMED[entry.phase] ? { ...entry, phase: RENAMED[entry.phase] } : entry))
}

/**
 * A draft as the box holds one: { text, files }, its words and the files and pictures going with
 * them (descriptors, lib/attachments.js). Opening a waiting message in the box sets the whole
 * draft aside (`editing.was`), and an edit that ends with its words left in the box parks it
 * whole, so its files never go with other words. An older build kept a draft as its words alone.
 */
export function draftOf(value) {
  if (typeof value === 'string') return { text: value, files: [] }
  return { text: typeof value?.text === 'string' ? value.text : '', files: restoredFiles(value?.files) }
}

/** Whether a draft holds anything: words or files. */
export const hasDraft = draft => Boolean(draft.text || draft.files.length)

const sameDraft = (one, other) => one.text === other.text && one.files.map(item => item.id).join('/') === other.files.map(item => item.id).join('/')

// A draft as kept: its words alone when nothing goes with them, as an older build kept it.
const stored = draft => (draft.files.length ? { text: draft.text, files: draft.files } : draft.text)

/** The files the box holds for drafts: its own, the one an open edit set aside, and the parked ones. */
export const heldFiles = ({ files = [], editing = null, parked = [] }) => [...files, ...(editing ? draftOf(editing.was).files : []), ...parked.flatMap(draft => draftOf(draft).files)]

/**
 * What the box keeps in `localStorage` (C8), or null for nothing: the draft, its files and
 * pictures (`files`, descriptors only: their bytes are in lib/attachment-bytes.js), the outbox,
 * and so that no typed words are ever lost, `edit` (the waiting message open in the box, with the words
 * typed over it and the edit's own key) and `parked` (drafts an edit pushed aside that then ended
 * with its words left in the box, newest last). While a message is open in the box, `text` and
 * `files` are the draft from before it. A save that is out or unanswered is not here: it has one
 * home, its own entry (`keptFlight`), which only its request's answer settles (C29).
 */
export function keptSay({ text, taskId, rows, editing = null, parked = [], files = [] }) {
  const edit = editing && !(editing.busy || editing.unsure) ? { id: editing.id, rowKey: editing.rowKey ?? null, text: editing.text, key: editing.key, said: text } : null
  const draft = editing ? draftOf(editing.was) : { text, files }
  const aside = parked.map(draftOf).filter(hasDraft)
  if (!hasDraft(draft) && !rows.length && !edit && !aside.length) return null
  return { text: draft.text, taskId, rows, ...(draft.files.length ? { files: draft.files } : {}), ...(edit ? { edit } : {}), ...(aside.length ? { parked: aside.map(stored) } : {}) }
}

/** The draft's files and pictures kept from before the popup closed, for this task only. */
export const restoredDraftFiles = (saved, taskId) => (saved?.taskId === taskId ? restoredFiles(saved.files) : [])

/**
 * The edit kept from before the popup closed, for this task only: { id, rowKey, text, was (the
 * draft it set aside, `draftOf`), key, said }. One whose save was out, or got no answer, comes
 * from its own entry (`restoredFlight`).
 */
export function restoredEdit(saved, taskId) {
  const edit = saved?.taskId === taskId ? saved.edit : null
  if (!edit || ![edit.id, edit.key, edit.text].every(value => typeof value === 'string' && value)) return null
  // The words typed over it may be none (C21: the person cleared the box and has not typed the
  // new ones yet).
  if (typeof edit.said !== 'string') return null
  return { id: edit.id, rowKey: typeof edit.rowKey === 'string' ? edit.rowKey : null, text: edit.text, was: draftOf({ text: saved.text, files: saved.files }), key: edit.key, said: edit.said }
}

/**
 * Where a save that is out, or got no answer, is kept (C20): an entry of its own under the edit's
 * key, beside the box's shared one. Another popup on the task rewrites the shared entry as its
 * own draft changes, and it never saw this edit, so the key and the exact words live where it
 * cannot reach. The entry is there until the save settles (C29): `out` says its request has no
 * answer yet, and only the request's own answer takes that away (`flightAfter`), in whichever
 * popup the person looks at it or dismisses it meanwhile.
 */
export const flightKey = (storageKey, key = '') => `${storageKey}:edit:${key}`

/** The entry for the save this box has out or unanswered, or null. `text` is what the box holds. */
export function keptFlight({ text, taskId, editing = null }) {
  if (!editing || !(editing.busy || editing.unsure)) return null
  return { taskId, id: editing.id, rowKey: editing.rowKey ?? null, text: editing.text, key: editing.key, said: text, was: stored(draftOf(editing.was)), ...(editing.busy ? { out: true } : {}) }
}

/**
 * A save's kept entry once its request is answered (`editOutcome`), or null for none: saved, or
 * over, leaves nothing to ask about. Anything else may be saved again with the same key and
 * words, so the entry stays, no longer `out`.
 */
export function flightAfter(entry, outcome) {
  if (!entry || outcome.phase === 'edited' || outcome.over) return null
  const { out: _, ...settled } = entry
  return settled
}

/**
 * The first unsettled save among the kept entries, for this task only, as restoredEdit gives an
 * edit, and `unsure`: it may have landed, so Save asks again under the same key with the exact
 * words, and never makes a second message. Plus `parked`: the draft that save pushed aside, when the box's shared entry no longer
 * has it (another popup's draft is there now). Drafts are whole (`draftOf`). Null for none.
 */
export function restoredFlight(entries, saved, taskId) {
  const flight = entries.find(entry => entry?.taskId === taskId && [entry.id, entry.key, entry.text, entry.said].every(value => typeof value === 'string' && value))
  if (!flight) return null
  const draft = saved?.taskId === taskId ? draftOf({ text: saved.text, files: saved.files }) : draftOf('')
  const aside = draftOf(flight.was)
  return {
    edit: { id: flight.id, rowKey: typeof flight.rowKey === 'string' ? flight.rowKey : null, text: flight.text, was: hasDraft(draft) ? draft : aside, key: flight.key, said: flight.said, unsure: true },
    parked: hasDraft(draft) && hasDraft(aside) && !sameDraft(aside, draft) ? [aside] : []
  }
}

/** The parked drafts kept from before the popup closed, for this task only, whole (`draftOf`). */
export function restoredParked(saved, taskId) {
  return saved?.taskId === taskId && Array.isArray(saved.parked) ? saved.parked.filter(draft => typeof draft === 'string' || (draft && typeof draft === 'object')).map(draftOf).filter(hasDraft) : []
}
