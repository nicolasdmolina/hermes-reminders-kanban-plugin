// Message Hermes (task chat parity, slices 1, 2 and 5): while a task works in its Hermes chat, a
// message typed here goes into that chat as the person's own, the way Desktop's composer sends
// it, and waits behind the running turn. What waits is listed right above the box, oldest first:
// Hermes' queue, merged with this popup's own sends (lib/chat-queue.js). A task Hermes has not
// started has no box: typing before Hermes starts is not built (#254).
// Where the server offers it, a waiting message also has Steer (ticket 02): it goes into the turn
// Hermes is running now, and the row says Steering until Hermes settles it with that turn. The
// box and the rows are the regular chat composer's (ticket 05): the rows are QueueSection.jsx,
// and with nothing typed the box's round button is Stop, which the board's footer hands over
// (StopControl.jsx). Edit opens a waiting message in the box: saving puts the new words at the
// back of the line under the edit's own key, and Escape puts back what was being typed.
// The keys are the regular chat's (lib/composer-keys.js): Enter on an empty box steers the first
// waiting message, Up opens the newest one, and with none waiting Up and Down walk what was sent.
// Escape never stops Hermes here: stopping a task ends its run.
// While Hermes works and the box has words, a Steer button sits left of the round button, as in
// the regular chat (ticket 06): it queues the words, then steers that
// message into the turn shown running when it was pressed, through the same Steer a waiting row
// has, so its refusals and row states are that Steer's. Steer has no key of its own.
// Then the round button is Desktop's busy send, Redirect (ticket 09): the words go into the turn
// shown running, as the person's correction, and that turn goes on with them. Desktop's Queue
// button sits left of it, and Enter and Cmd/Ctrl+Enter still queue, so only that click redirects.
// Only confirmed non-delivery falls back to Queue. An uncertain outcome stays unconfirmed.
// The arrow routes slash commands through the command handler.
// pills: the regular chat's model and effort pills (ChatModel.jsx), first in the box's controls.
// Files and pictures (ticket 07) come from the "+" menu left of the field, a drop or a paste, and
// show as pills over it (Attachments.jsx). They go with the next message, also alone, and wait
// with it until Hermes confirms it: their descriptors are kept with the draft and the outbox
// (lib/chat-queue.js), their bytes in this window (lib/attachment-bytes.js), so Retry posts the
// same bytes under the same key. A message with them is never steered or edited (Hermes takes
// neither for one), so the box hides its Steer and keeps them out of an edit. A press made while
// one is still being read waits for it, so nothing goes without what was added before the press;
// one press waits at a time, and none outlives its popup.
// A draft is its words and its files together: an edit sets it aside whole and gives it back
// whole, so its files never go with other words.
// A slash at the start of the box opens the regular chat's command drawer (ticket 08,
// useSlashMenu.js), and a command sent runs for the task's chat instead of going to it as words
// (lib/slash-commands.js), named by the chat the popup shows, so a chat that replaced it runs
// nothing. Its answer shows above the box (CommandAnswer.jsx); /queue and /steer put their words
// in as the box's own message, a /steer one steered as the box's Steer does, and /stop is the
// board's Stop for that same chat; one that runs only in Hermes (a skill among them) offers Open
// in Hermes with the command kept in the box, for as long as the box holds exactly those words. A
// command keeps its key until the box it was sent from is settled. The box's Steer and an edit's
// Save never take a command.
// Contracts: reminders_kanban/api/chat-messages-contract.md, chat-commands-contract.md.
// The box takes dictation and `@` references as the regular chat's does (ticket 10): the mic sits
// after the pills and its strip over the field (Dictation.jsx); the `@` list opens over the box
// and has the keys first while it is open (Mentions.jsx). Escape drops a take (recording or
// transcribing), then closes the list, then leaves an edit. A take belongs to the draft it began
// on: whatever replaces that draft in the box (a send, an edit opened, saved or left, one sent
// before brought back) drops the take, so Hermes' late words never land in another draft, and
// what was sent or saved stays as it went. So does another chat replacing the task's (chatId).
import * as sdk from '@hermes/plugin-sdk'
import { Codicon, Tip } from '@hermes/plugin-sdk'
import { useEffect, useMemo, useRef, useState } from 'react'

import { bytes, dataUrl } from '../lib/attachment-bytes.js'
import { admit, attachmentName, heldIds, pictureOf } from '../lib/attachments.js'
import { draftOf, editOutcome, flightAfter, flightKey, hasDraft, heldFiles, keptFlight, keptSay, mark, outboxAfter, outboxWith, queueRows, restoredDraftFiles, restoredEdit, restoredFlight, restoredOutbox, restoredParked, ROW_STATES, sendBody, sendChange, sendOutcome, steerBody, steerOutcome, steersAfter, steersOwed } from '../lib/chat-queue.js'
import { pressKey, sentBefore } from '../lib/composer-keys.js'
import { COMPOSER_MODES, queueButton, roundButton, steerableText, steerButton } from '../lib/composer-mode.js'
import { KEEPS_ESCAPE, ownsEscape } from '../lib/keeps-escape.js'
import { AttachButton, AttachmentPills, DropSheet, useAttachmentHold, useClipboardRead, useFileDrop } from './Attachments.jsx'
import { commandOutcome, helpText, slashCommand, slashSubmit } from '../lib/slash-commands.js'
import { chatCommandsPath, classifyLinkError, draftKey, messagePath, messagesPath } from '../lib/task-link.js'
import { CommandAnswer } from './CommandAnswer.jsx'
import { CompletionDrawer } from './CompletionDrawer.jsx'
import { coarsePointer, ComposerField, EditBanner, KeyTip, newKey, RoundButton, store } from './ComposerField.jsx'
import { withWords } from '../lib/dictation.js'
import { MicButton, useDictation, VoiceStrip } from './Dictation.jsx'
import { useComposerCopy } from './host-copy.js'
import { useMentions } from './Mentions.jsx'
import { QueueSection } from './QueueSection.jsx'
import { STOP_TIP, StopSlotContext } from './StopControl.jsx'
import { useSlashMenu } from './useSlashMenu.js'
import { useTurnBlocked } from './useTurnBlocked.js'

// The backend refuses longer text (typed.LIMIT).
const LIMIT = 4000
// Desktop's Queue button icon (lib/icons Layers3), where the host lends its icons.
const Layers = sdk.icons?.Layers3 ?? null
// A second click of a double click on Send lands on the same button, which is Stop by then (the
// box just emptied). In the regular chat that only interrupts a turn; here Stop ends the task's
// run, so the button waits this long after a click that did something before it stops anything.
// Where the click brought an earlier draft back into the box the button is still the arrow, and
// it waits the same way before it sends words nobody typed just now (C22).
const STOP_GUARD_MS = 600
// What Steer costs, under its name on the button itself (no helper text): the turn's own result
// is not offered once a message was steered into it (ADR 004), so the card asks for Retry.
const STEER_COST = "That turn's result will need a Retry."
const UNSURE_EDIT = 'The edit may not have saved. Save it again.'
const FILE_GONE = 'A file in the box is gone. Remove it and add it again.'
// What a send whose file bytes this window no longer has gets: nothing is posted.
const GONE = Symbol('gone')
const EDIT_COMMAND = "A waiting message can't become a command."
// The board's words for a stop the popup's /stop is done with (stopOutcome's verdict).
const STOPPED = ['stopped', 'already_stopped']
// A command's notice is about the box, never about a row.
const COMMAND = 'command'


/**
 * chat: the task's chat as last read ({ queue, running, turn }), null while the read has not
 * landed. asked: the chat read's mark (undefined until one lands). occurrence: the occurrence the
 * chat read is scoped to (null for the current one), which keys the draft.
 * pinned: the occurrence on screen, which Send, Remove and Steer name, so none reaches one that
 * replaced it meanwhile (null: the current one). beside: Desktop's board actions, shown above the
 * box; their Stop becomes the box's round button. pills: the model and effort pills for the box's
 * controls (Desktop only), or null. onOpenChat(draft, expect): opens the task's chat in Hermes with
 * `draft` in its box, only while it is still the chat `expect` (its conversation id), or null where
 * this popup cannot open Hermes (opening means a request is in flight).
 */
export function ChatSay({ api, asked, autoFocus = false, beside = null, chat, chatId = null, dest, occurrence, onOpenChat = null, opening = false, pills = null, pinned = occurrence, taskId }) {
  const copy = useComposerCopy()
  const storageKey = draftKey(dest, occurrence, 'say')
  // What an earlier popup kept (lib/chat-queue.js, keptSay): read once, as this one opens.
  // A save that was out or unanswered comes from its own entry (C20), which no other popup's
  // draft can have replaced.
  const [kept] = useState(() => {
    const saved = store.read(storageKey)
    const flight = restoredFlight(store.keys(flightKey(storageKey)).map(key => store.read(key)), saved, taskId)
    return { saved, edit: flight?.edit ?? restoredEdit(saved, taskId), parked: [...restoredParked(saved, taskId), ...(flight?.parked ?? [])] }
  })
  const [text, setText] = useState(() => kept.edit?.said ?? kept.saved?.text ?? '')
  const [outbox, setOutbox] = useState(() => restoredOutbox(kept.saved, taskId))
  // The files and pictures going with the next message, in the order added (lib/attachments.js),
  // and the bytes this popup holds for them, for the drafts set aside and for its sends, by id.
  // While a message is open in the box the draft's files are set aside with its words.
  const [files, setFiles] = useState(() => (kept.edit ? [] : restoredDraftFiles(kept.saved, taskId)))
  const [blobs, setBlobs] = useState(() => new Map())
  // Removes on their way, and the messages a Remove took back (hidden until the chat drops them).
  const [removing, setRemoving] = useState(() => new Set())
  const [removed, setRemoved] = useState([])
  // Steers this popup asked for, by message id: where each answer put its message, until a
  // chat read asked after it shows where the message is.
  const [steers, setSteers] = useState({})
  // Whether the turn shown running waits on the person, as last read ({ turn, blocked, heldOn }),
  // for a steer the box sends on its own.
  const held = useRef({ turn: null, blocked: false, heldOn: () => {} })
  // What a refusal said: { id, text }. It shows on the row it is about while that row waits, and
  // above the rows once it is gone.
  const [notice, setNotice] = useState(() => (kept.edit?.unsure ? { id: kept.edit.id, text: UNSURE_EDIT } : null))
  // The footer's Stop, handed to the round button ({ busy, stop }), while one is on offer.
  const [stopSlot, setStopSlot] = useState(null)
  // The waiting message open in the box: { id, rowKey, text (as it waits), was (the draft the box
  // held before, { text, files }), key (this edit's own), busy (a save is out), unsure (a save got
  // no answer) }. It is kept with the words typed over it, so a popup closed mid-edit opens on the
  // same edit, and an unanswered save asks again under the same key.
  const [editing, setEditing] = useState(() => {
    if (!kept.edit) return null
    const { said: _, ...open } = kept.edit
    return open
  })
  // Drafts ({ text, files }) an edit pushed aside that then ended with its words left in the box
  // (Hermes started the message, it left the line), newest last. Each comes back whole once the
  // box is sent or emptied.
  const [parked, setParked] = useState(() => kept.parked)
  const park = was => hasDraft(was) && setParked(current => [...current, was])
  // The draft an edit set aside comes back whole: its words, and its files ahead of any in the box.
  const restore = was => {
    replace(was.text)
    setFiles(current => [...was.files, ...current])
  }
  // A command on its way ({ text }), and the last one's answer shown above the box.
  const [commanding, setCommanding] = useState(null)
  const [answer, setAnswer] = useState(null)
  // The chat this popup shows, which every command names (chat-commands-contract.md).
  const conversation = chat?.conversation ?? null
  // The command in the box ({ taskId, chat, text, key, turn, draft }), kept before it goes out
  // and until the box it was sent from (`draft`, exactly as typed) is settled: the same words
  // again, here or in a popup opened later, go under the same key, so what Hermes already did is
  // answered from its record, never done twice. Only a settled command lets it go (`settle`).
  const commandKey = `${storageKey}:command`
  // A rename may have landed even when its answer was lost. Keep its original key
  // across intervening commands until this particular rename settles.
  const renamePrefix = `${commandKey}:rename:`
  // Which earlier message Up brought into the box (an index into `history`), or null.
  const [browsing, setBrowsing] = useState(null)
  const history = useMemo(() => sentBefore(chat, LIMIT), [chat])
  const field = useRef(null)
  // The caret goes back to the box after every send, steer, edit and remove, as in the regular chat.
  const refocus = () => field.current?.focus({ preventScroll: true })
  const latest = useRef({ text, outbox, editing, parked, files, blobs, commanding, stopSlot })
  latest.current = { text, outbox, editing, parked, files, blobs, commanding, stopSlot }
  // What a press just changed, ahead of the render that shows it, so a press that waited behind
  // it sees the box as it left it (a draft is sent or set aside once).
  const shown = over => {
    latest.current = { ...latest.current, ...over }
  }
  // Work a press left waiting belongs to this popup: once it closes none of it runs, so nothing
  // goes from a closed popup and nothing it held overwrites what the next one keeps.
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  // Sends go out one at a time, in the order typed, so Hermes queues them in that order.
  const line = useRef(Promise.resolve())
  // A click on the round button just acted (STOP_GUARD_MS): Stop shows disabled until the timer
  // ends. A timer, never the wall clock, which a time sync can set back. `untouched`: the box
  // still holds what that click left in it, so the arrow waits too. Typing makes the words the
  // person's own again, and Enter is always its own press.
  const [guarded, setGuarded] = useState(false)
  const [untouched, setUntouched] = useState(false)
  const guard = useRef(null)
  useEffect(() => () => clearTimeout(guard.current), [])

  // The entry of the save this popup has out or unanswered (lib/chat-queue.js, flightKey).
  const flying = useRef(kept.edit?.unsure ? flightKey(storageKey, kept.edit.key) : null)
  // Everything typed here is kept as it changes: `over` names what a caller changed in the same
  // breath, before the next render shows it.
  const keep = (rows = latest.current.outbox, over = {}) => {
    const now = { ...latest.current, ...over, taskId, rows }
    store.write(storageKey, keptSay(now))
    // The save that is out has its own entry, there exactly as long as it is unsettled. It is
    // written as the save goes out. One already there is its request's to settle (`saveEdit`):
    // a popup that only shows it, or asks again later, never takes its `out` away (C29).
    const flight = keptFlight(now)
    const entry = flight && flightKey(storageKey, flight.key)
    if (flying.current && flying.current !== entry) store.write(flying.current, null)
    if (entry && (flight.out || !store.read(entry))) store.write(entry, flight)
    flying.current = entry
  }
  useEffect(() => keep(outbox), [storageKey, text, editing, parked, outbox, files]) // eslint-disable-line react-hooks/exhaustive-deps

  // The bytes of the files kept with the drafts come back as the popup opens; one whose bytes are
  // gone shows so, and the box will not send it. Nothing else is cleared here: bytes no draft
  // names may be a file another popup on the task is adding right now.
  useEffect(() => {
    const ids = heldFiles(latest.current).map(item => item.id)
    if (!ids.length) return
    let live = true
    void Promise.all(ids.map(id => bytes().get(id).catch(() => null))).then(found => {
      if (!live) return
      setBlobs(current => new Map([...current, ...ids.flatMap((id, at) => (found[at] ? [[id, found[at]]] : []))]))
      const gone = new Set(ids.filter((_, at) => !found[at]))
      if (!gone.size) return
      const flag = list => list.map(item => (gone.has(item.id) ? { ...item, missing: true } : item))
      setFiles(flag)
      setEditing(current => (current?.was.files.some(item => gone.has(item.id)) ? { ...current, was: { ...current.was, files: flag(current.was.files) } } : current))
      setParked(current => current.map(draft => ({ ...draft, files: flag(draft.files) })))
    })
    return () => {
      live = false
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const heldAttachments = useMemo(() => heldIds(heldFiles({ files, editing, parked }), outbox), [files, editing, parked, outbox])
  useAttachmentHold(heldAttachments, blobs, setBlobs)
  // A Steer from the box whose send got no answer is finished by the read that lists its message
  // by the send's key (steersOwed), into the turn shown when Steer was pressed; once read, the
  // message leaves the outbox, so each is steered once.
  const owed = useRef(new Set())
  useEffect(() => {
    if (!chat || asked === undefined) return
    for (const row of steersOwed(latest.current.outbox, chat)) {
      if (owed.current.has(row.key)) continue
      owed.current.add(row.key)
      void steer(row, { quietly: true })
    }
    setOutbox(current => outboxAfter(current, chat, asked))
    setSteers(current => steersAfter(current, asked))
  }, [chat, asked])
  useEffect(() => {
    if (autoFocus) field.current?.focus({ preventScroll: true })
  }, [autoFocus])

  // The bytes a send carries, as the route takes them ({ kind, name, data }), in the order added;
  // GONE when this window no longer has one of them.
  const carriedBodies = async carried => {
    const out = []
    for (const item of carried) {
      const blob = latest.current.blobs.get(item.id) ?? (await bytes().get(item.id).catch(() => null))
      if (!blob) return GONE
      out.push({ kind: item.kind, name: item.name, data: await dataUrl(blob) })
    }
    return out
  }
  // how: { steer } for Steer from the box, or { redirect } for Redirect: the turn its words go
  // into ({ turn }), kept with the send so Retry, here or in a popup opened again, asks for the
  // same thing. A Retry of a Redirect names that press, which the server never sends twice.
  const post = (key, said, over = {}, how = {}, carried = []) => {
    const current = latest.current.outbox
    const known = current.find(entry => entry.key === key)
    const entry = known ? { ...known, phase: 'sending' } : { key, text: said, phase: 'sending', ...(carried.length ? { files: carried } : {}), ...how }
    const going = entry.files ?? []
    const steering = entry.steer ?? null
    const next = known ? outboxWith(current, key, { phase: 'sending' }) : [...current, entry]
    // Kept before the request, so a popup closed mid-send offers the same key again (Retry).
    keep(next, over)
    setOutbox(next)
    line.current = line.current.then(async () => {
      let outcome
      try {
        const attachments = going.length ? await carriedBodies(going) : null
        outcome =
          attachments === GONE
            ? { phase: 'not_sent', reason: 'files_gone' }
            : sendOutcome(await api.post(messagesPath(dest, pinned), { ...sendBody(entry), ...(attachments ? { attachments } : {}) }))
      } catch (error) {
        outcome = sendOutcome(null, error)
      }
      setOutbox(rows => outboxWith(rows, key, sendChange(outcome, mark())))
      // Steered once: an answer that comes after this popup closed leaves it to the read of the
      // one opened again (steersOwed), and one a read already finished is not steered again.
      if (steering && outcome.phase === 'sent' && alive.current && !owed.current.has(key)) {
        owed.current.add(key)
        await steer({ id: outcome.message.id, key, turn: steering.turn })
      }
    })
  }

  const said = text.trim() ? text : ''
  // The words a press sends: the box as this popup last showed it, also for a press that waited.
  const words = () => (latest.current.text.trim() ? latest.current.text : '')
  // Files go with the next message and are kept out of an edit, which changes only words.
  const attached = !editing && files.length > 0
  const locked = Boolean(commanding || editing?.busy || editing?.unsure)
  const [editTranscript, setEditTranscript] = useState(null)
  const dictation = useDictation({
    api,
    dest,
    chat: chatId,
    // The words are for the draft, or the waiting message open in the box: a take for an edit
    // that ends (saved, dismissed, or Hermes started the message) is dropped with it.
    target: editing?.id ?? null,
    onWords: words => {
      // A save's words stay as they went (its take was dropped as it went out).
      if (latest.current.editing?.busy || latest.current.editing?.unsure) return
      if (latest.current.editing) return setEditTranscript({ id: latest.current.editing.id, words })
      setUntouched(false)
      setText(current => withWords(current, words))
    },
    onProblem: text => setNotice({ id: 'dictation', text }),
    refocus
  })
  const mentions = useMentions({ api, dest, occurrence: pinned, chat: chatId, field, text, setText, enabled: !locked })
  const dictating = dictation.phase !== 'idle'
  // Another draft takes the box's place: the take under way was for the one it replaces.
  const replace = value => {
    dictation.cancel()
    setText(value)
  }

  // Files from the "+" menu, a drop or a paste join the box in the order given, one add at a time
  // so the limits count each (lib/attachments.js admit). What one leaves out is said above the box.
  // `incoming`: the files, or a promise of them or of { refusal } (Paste image reads the
  // clipboard), so an add counts as read from its first moment. `reading`: adds still being read;
  // `refused`: how many adds left something out, and what the last one said.
  const adding = useRef(Promise.resolve())
  const reading = useRef(0)
  const refused = useRef({ count: 0, text: null })
  const [readingNow, setReadingNow] = useState(false)
  // The press waiting on adds, if one does: { text, refused } as the box was when it was pressed.
  // There is one at a time: another press while it waits is the same press.
  const waiting = useRef(null)
  const refuse = text => {
    refused.current = { count: refused.current.count + 1, text }
    setNotice({ id: null, text })
  }
  const addFiles = incoming => {
    setAnswer(current => (current?.kind === 'hermes' ? null : current))
    if (!reading.current) refused.current.text = null
    reading.current += 1
    setReadingNow(true)
    adding.current = adding.current
      .then(async () => {
        const given = await incoming
        const sniffed = Array.isArray(given)
          ? await Promise.all(given.map(async file => ({ file, picture: pictureOf(new Uint8Array(await file.slice(0, 16).arrayBuffer().catch(() => new ArrayBuffer(0)))) })))
          : null
        if (!alive.current || latest.current.editing || latest.current.commanding) return
        if (!sniffed) return refuse(given.refusal)
        const { take, refusal } = admit(latest.current.files, given)
        const added = take.map(at => {
          const { file, picture } = sniffed[at]
          return { id: newKey(), kind: picture ? 'image' : 'file', name: attachmentName(file.name, picture), size: file.size, type: picture?.type ?? file.type ?? '' }
        })
        for (const [at, item] of added.entries()) void bytes().put(item.id, sniffed[take[at]].file)
        const fresh = new Map(latest.current.blobs)
        added.forEach((item, at) => fresh.set(item.id, sniffed[take[at]].file))
        latest.current = { ...latest.current, files: [...latest.current.files, ...added], blobs: fresh }
        setBlobs(fresh)
        setFiles(latest.current.files)
        if (refusal) refuse(refusal)
        else if (!refused.current.text) setNotice(null)
        refocus()
      })
      .catch(() => {})
      .finally(() => {
        reading.current -= 1
        if (!reading.current) setReadingNow(false)
      })
  }
  // A press made while files are still being read waits for them, so they go with the words (or,
  // for Edit, wait with the draft). A send or Steer that waited is dropped when one of those adds
  // left something out, whose note says why, or when the words changed meanwhile: what goes is
  // always what was in the box when it was pressed, and it goes once.
  const afterReads = (work, { guard = true } = {}) => {
    if (!reading.current) return work()
    if (guard && waiting.current) return
    const pressed = { text: latest.current.text, refused: refused.current.count }
    if (guard) waiting.current = pressed
    adding.current = adding.current.then(() => {
      if (waiting.current === pressed) waiting.current = null
      if (!alive.current) return
      if (!guard) return work()
      if (refused.current.count !== pressed.refused) return setNotice({ id: null, text: refused.current.text })
      if (!latest.current.editing && latest.current.text === pressed.text) work()
    })
  }
  const removeFile = item => {
    setFiles(current => current.filter(entry => entry.id !== item.id))
    setNotice(current => (current?.text === FILE_GONE ? null : current))
    refocus()
  }
  // A pasted picture joins the box, as in the regular chat; words pasted with it go in as typed.
  const onPaste = event => {
    if (latest.current.editing || latest.current.commanding) return
    const pictures = [...(event.clipboardData?.items ?? [])].filter(item => item.kind === 'file' && item.type.startsWith('image/')).map(item => item.getAsFile()).filter(Boolean)
    if (!pictures.length) return
    addFiles(pictures)
    if (!event.clipboardData.getData('text').trim()) event.preventDefault()
  }
  // Paste image, from the "+" menu: the first picture on the clipboard, where the page may read it.
  // It counts as an add from the moment it is chosen, through the clipboard's answers, and finding
  // none is a refusal like any add's.
  const canReadClipboard = useClipboardRead()
  const pasteImage = () =>
    addFiles(
      (async () => {
        try {
          for (const item of await navigator.clipboard.read()) {
            const type = item.types.find(kind => kind.startsWith('image/'))
            if (type) return [new File([await item.getType(type)], '', { type })]
          }
          return { refusal: copy.noClipboardImage }
        } catch {
          return { refusal: copy.clipboardPasteFailed }
        }
      })()
    )
  const drop = useFileDrop(addFiles, !editing && !commanding)

  // The draft in the box, words and files, is set aside whole while the message is open.
  const edit = row => {
    const open = latest.current.editing
    if (open?.busy) return
    setNotice(null)
    const next = { id: row.id, rowKey: row.key, text: row.text, was: open ? open.was : { text: latest.current.text, files: latest.current.files }, key: newKey() }
    shown({ editing: next, text: row.text, files: [] })
    setEditing(next)
    replace(row.text)
    setFiles([])
    refocus()
  }
  const openEdit = row => afterReads(() => edit(row), { guard: false })
  // A save whose request is still out is dismissed here only: its entry stays until that request
  // settles, so a later popup can still ask again with the key and the exact words. Escape and
  // every dismissal a read makes go through here (C37).
  const release = () => {
    if (flying.current && store.read(flying.current)?.out) flying.current = null
  }
  const cancelEdit = () => {
    const open = latest.current.editing
    if (!open || open.busy) return
    release()
    restore(open.was)
    setEditing(null)
    refocus()
  }
  const saveEdit = async () => {
    const open = latest.current.editing
    if (!open || open.busy || !said || said.length > LIMIT) return
    refocus()
    // Nothing changed: the message keeps its place in the line.
    if (said === open.text) return cancelEdit()
    // A command typed over it would wait as words, never run.
    if (slashCommand(said)) return setNotice({ id: COMMAND, text: EDIT_COMMAND })
    setNotice(null)
    // The words go as they are now: a take under way would change them after they went.
    dictation.cancel()
    setEditing({ ...open, busy: true })
    // Kept before the request, so a popup closed mid-save asks again under the same key.
    keep(undefined, { editing: { ...open, busy: true } })
    let outcome
    try {
      outcome = editOutcome(await api.post(messagePath(dest, pinned, open.id), { action: 'edit', key: open.key, text: said }))
    } catch (error) {
      outcome = editOutcome(null, error)
    }
    // The request is answered: its kept entry is settled here, also when this popup has closed
    // meanwhile or the person dismissed the save in another one.
    const entry = flightKey(storageKey, open.key)
    store.write(entry, flightAfter(store.read(entry), outcome))
    if (outcome.phase === 'edited') {
      // The old message is gone and the edit is a new one at the back: listed from the answer
      // until a chat read shows it.
      setRemoved(current => [...current, open.id])
      setOutbox(rows => [...rows.filter(entry => entry.key !== open.key), { key: open.key, text: said, phase: 'sent', message: outcome.message, answered: mark() }])
      restore(open.was)
      setEditing(null)
    } else if (outcome.phase === 'not_confirmed') {
      // It may have saved. The same key and words again answer the message that edit made, so
      // the words stay as sent until an answer comes.
      setEditing({ ...open, busy: false, unsure: true })
      setNotice({ id: open.id, text: UNSURE_EDIT })
    } else if (outcome.over) {
      // Nothing left to edit: the typed words stay in the box as a new message, and the draft
      // from before the edit, with its files, comes back after them.
      park(open.was)
      setEditing(null)
      if (outcome.gone) {
        setRemoved(current => [...current, open.id])
        if (open.rowKey) setOutbox(rows => outboxWith(rows, open.rowKey, null))
      }
      // Steered from another window meanwhile. Never hidden: Hermes puts it back in the queue
      // if the turn ends before taking it, and the chat read then lists it waiting again.
      if (outcome.steering) setSteers(current => ({ ...current, [open.id]: { phase: 'steering', answered: mark() } }))
      setNotice({ id: open.id, text: outcome.notice })
    } else {
      // Nothing was sent. The next save is a new edit: Hermes ties a key to the words it came with.
      setEditing({ ...open, busy: false, key: newKey() })
      setNotice({ id: open.id, text: outcome.notice })
    }
  }

  // The box empties, and a draft an ended edit pushed aside comes back now.
  const empty = () => {
    const waiting = latest.current.parked
    // Files picked after the press belong to a new draft. Restore the parked one only once
    // those reads have finished and the box is empty.
    const back = reading.current ? { ...draftOf(''), parked: waiting } : { ...draftOf(''), ...waiting.at(-1), parked: waiting.slice(0, -1) }
    shown(back)
    replace(back.text)
    setParked(back.parked)
    setFiles(back.files)
    setBrowsing(null)
    refocus()
    return back
  }
  const send = (how = {}) => {
    const said = words()
    const carried = latest.current.files
    if (latest.current.commanding || (!said && !carried.length) || said.length > LIMIT) return
    if (carried.some(item => item.missing)) return setNotice({ id: null, text: FILE_GONE })
    if ((how.redirect || how.steer) && (carried.length || slashCommand(said) || reading.current || latest.current.editing)) return
    const command = slashSubmit(said, { attached: carried.length })
    if (!command) return post(newKey(), said, empty(), how, carried)
    slash.close(said)
    if (command.kind === 'notice') return setNotice({ id: COMMAND, text: command.text, draft: said, attached: Boolean(carried.length) })
    void runCommand(command.text)
  }
  useEffect(() => {
    if (notice?.draft !== undefined && (notice.draft !== text || notice.attached !== attached)) setNotice(null)
  }, [notice, text, attached])
  // A command runs for the task's chat (chat-commands-contract.md). While it is out the box holds
  // it, read only; what it answered decides what the box keeps.
  // Stop can finish after the board has replaced this composer. Update a
  // reopened copy only if it still holds the exact submitted draft.
  useEffect(() => {
    const confirmed = ({ detail }) => {
      const now = latest.current
      if (detail.storageKey !== storageKey || detail.pending.chat !== conversation ||
          detail.pending.taskId !== taskId || now.text !== detail.pending.draft ||
          now.editing || now.commanding || now.files.length || reading.current) return
      empty()
    }
    window.addEventListener('rk-stop-confirmed', confirmed)
    return () => window.removeEventListener('rk-stop-confirmed', confirmed)
  }, [storageKey, conversation, taskId]) // eslint-disable-line react-hooks/exhaustive-deps
  const runCommand = async typed => {
    if (latest.current.commanding) return
    if (!conversation) return setNotice({ id: COMMAND, text: commandOutcome({ status: 'refused', reason: 'no_chat' }).text })
    const rename = /^\/title[\s\u0085\u001c-\u001f]/i.test(typed)
    const keys = rename ? [commandKey, ...store.keys(renamePrefix)] : [commandKey]
    const kept = keys.map(key => store.read(key)).find(row => row?.taskId === taskId && row.chat === conversation && row.text === typed)
    const pending = { ...(kept ?? { taskId, chat: conversation, text: typed, key: newKey(), turn: chat?.turn ?? null }), draft: latest.current.text }
    if (rename) store.write(renamePrefix + pending.key, pending)
    store.write(commandKey, pending)
    setNotice(null)
    setAnswer(null)
    dictation.cancel()
    setCommanding({ text: typed })
    let outcome
    try {
      outcome = commandOutcome(await api.post(chatCommandsPath(dest, pinned), { key: pending.key, text: typed, chat: pending.chat }))
    } catch (error) {
      outcome = commandOutcome(null, error)
    }
    if (!alive.current) return
    setCommanding(null)
    if (outcome) answered(outcome, typed, pending)
    refocus()
  }
  // The command is done with: the box empties, and is kept empty, then its key goes. Only while
  // the box still holds exactly what the command was sent from, so words typed since stay, and
  // never another command's key. words: /queue's or /steer's, sent from the box as its own
  // message under the command's key, for the chat it was typed in (a /steer one into the turn
  // shown when it was first sent).
  const settle = (pending, words = null, steering = false) => {
    if (latest.current.text !== pending.draft || latest.current.files.length || reading.current) return
    // Another popup may have saved a different draft while the command was running.
    const saved = store.read(storageKey)
    if (saved?.taskId !== taskId || saved.text !== pending.draft || saved.files?.length || saved.edit) return
    const back = empty()
    if (words) post(pending.key, words, back, { chat: pending.chat, ...(steering ? { steer: { turn: pending.turn } } : {}) })
    else keep(undefined, back)
    store.write(renamePrefix + pending.key, null)
    if (store.read(commandKey)?.key === pending.key) store.write(commandKey, null)
  }
  const answered = (outcome, typed, pending) => {
    const say = text => setNotice({ id: COMMAND, text })
    if (outcome.kind === 'notice') return say(outcome.text)
    if (outcome.kind === 'output') {
      setAnswer({ kind: 'output', command: outcome.command, text: outcome.text })
      return settle(pending)
    }
    if (outcome.kind === 'hermes' || (outcome.run === 'pills' && !pills)) {
      return setAnswer({ kind: 'hermes', command: outcome.command, text: outcome.text ?? null, typed, chat: pending.chat, draft: pending.draft })
    }
    if (outcome.run === 'help') {
      setAnswer({ kind: 'output', command: outcome.command, text: helpText(outcome.menu) })
      return settle(pending)
    }
    if (outcome.run === 'pills') return say('Use the model and effort pills in the box.')
    if (outcome.run === 'stop') {
      const slot = latest.current.stopSlot
      if (!slot || slot.busy) return say(slot ? 'Already stopping.' : 'Nothing is running.')
      // The board's Stop, for the chat the command named: a task bound to another chat since
      // stops nothing. The box keeps the command until the board's word is a stop; anything
      // else (still stopping, a refusal) leaves it there, and the footer says why.
      return void Promise.resolve(slot.stop({ conversation: pending.chat })).then(verdict => {
        if (!STOPPED.includes(verdict)) return
        if (alive.current) return settle(pending)
        // A task refresh can remove the composer before Stop returns. Change only
        // the saved draft that still belongs to this press, preserving the outbox.
        const saved = store.read(storageKey)
        if (store.read(commandKey)?.key !== pending.key || saved?.taskId !== taskId ||
            saved.text !== pending.draft || saved.files?.length || saved.edit) return
        const parked = saved.parked ?? []
        store.write(storageKey, keptSay({ ...saved, ...draftOf(parked.at(-1)), parked: parked.slice(0, -1) }))
        store.write(commandKey, null)
        window.dispatchEvent(new window.CustomEvent('rk-stop-confirmed', { detail: { storageKey, pending } }))
      })
    }
    // /queue and /steer send their words from the box; bare, they say what to type.
    if (outcome.words) return settle(pending, outcome.words, outcome.run === 'steer')
    say(`Type a message after ${outcome.command}.`)
  }
  // An offer to run a command in Hermes is for the box exactly as it was sent: any change, a
  // space included, drops it.
  useEffect(() => {
    if (answer?.kind === 'hermes' && text !== answer.draft) setAnswer(null)
  }, [text, answer])
  // Steer from the box: the words wait in the line like any send, and once Hermes has them that
  // message is steered as a row's Steer would, into the turn the chat read showed running when
  // Steer was pressed (chat.turn), never one that started after; a send Retry asks again for is
  // steered there too. If that turn ended first, Hermes refuses it not_now: the words keep
  // waiting, and the row offers Steer under the turn now.
  const steerTyped = () => {
    const turn = chat?.turn ?? null
    afterReads(() => {
      if (latest.current.editing || slashCommand(latest.current.text) || latest.current.files.length) return
      send({ steer: { turn } })
    })
  }
  // What this box can do, by the names the mode table and the key decision use
  // (lib/composer-mode.js, lib/composer-keys.js pressKey).
  const actions = {
    queue: () => afterReads(() => send()),
    // Into the turn the chat read shows running now (chat.turn), never one that started after.
    redirect: () => send({ redirect: { turn: chat?.turn ?? null } }),
    save: () => void saveEdit(),
    steer: ({ row }) => void steer(row),
    edit: ({ row }) => openEdit(row),
    cancel: () => cancelEdit(),
    recall: ({ index }) => {
      setBrowsing(index)
      replace(index === null ? '' : history[index])
    }
  }
  /** Enter, the chord and the round button: whatever the mode on screen names (`name`: the round
   *  button's own action while it is not the mode's `enter`). False: nothing to do. */
  const submit = (name = COMPOSER_MODES[latest.current.editing ? 'editing' : 'working'].enter) => {
    const open = latest.current.editing
    const said = words()
    if ((!said && (open || (!latest.current.files.length && !reading.current))) || said.length > LIMIT || open?.busy || latest.current.commanding) return false
    actions[name]()
    return true
  }
  // The wait starts only for a click that did something. A second click inside it is the same
  // gesture: it sends nothing and stops nothing.
  const waits = guarded && untouched
  const clickSend = name => {
    if (waits || !submit(name)) return
    clearTimeout(guard.current)
    setGuarded(true)
    setUntouched(true)
    guard.current = setTimeout(() => setGuarded(false), STOP_GUARD_MS)
  }
  // Escape leaves the edit, from the box or from any of the rows' buttons, and the popup stays
  // open. With nothing open in the box it closes the popup as before. This is the composer's one
  // Escape handler, and lib/keeps-escape.js says whether the press is its own: never one an open
  // tooltip or an IME took.
  const onEscape = event => {
    if (!(editing || dictating) || !ownsEscape(event)) return
    event.stopPropagation()
    event.preventDefault()
    if (dictating) dictation.cancel()
    else cancelEdit()
  }

  const remove = async row => {
    // Deleting the message open in the box ends its edit first.
    if (latest.current.editing?.id === row.id) cancelEdit()
    refocus()
    if (!row.id) return setOutbox(rows => outboxWith(rows, row.key, null))
    setNotice(null)
    setRemoving(current => new Set(current).add(row.id))
    let answer = null
    try {
      answer = await api.post(messagePath(dest, pinned, row.id), { action: 'remove' })
    } catch (error) {
      answer = { status: classifyLinkError(error) }
    }
    setRemoving(current => {
      const next = new Set(current)
      next.delete(row.id)
      return next
    })
    // Gone: it already started, or something else took it back. Either way it no longer waits,
    // and one this popup sent leaves its kept outbox, so a reopened popup never lists it again.
    if (answer?.status === 'removed' || answer?.reason === 'gone') {
      setRemoved(current => [...current, row.id])
      if (row.key) setOutbox(rows => outboxWith(rows, row.key, null))
    } else if (answer?.reason === 'steering') {
      // Steered from another window meanwhile. Never hidden: Hermes puts it back in the queue
      // if the turn ends before taking it, and the chat read then lists it waiting again.
      setSteers(current => ({ ...current, [row.id]: { phase: 'steering', answered: mark() } }))
      setNotice({ id: row.id, text: 'Hermes is already taking that message into this turn.' })
    } else setNotice({ id: row.id, text: answer?.status === 'sign_in' ? 'You were signed out.' : "Couldn't remove it. Try again." })
  }

  // quietly: a steer the box finishes on its own (a chat read's receipt) leaves the caret and
  // any notice where they are.
  // A steer is never sent into a turn that waits on the person (an approval, a question, a
  // viewer request): the message keeps its place, as Desktop queues typed words then. That
  // covers the steers the box sends on its own (after Steer from the box, and one a read says is
  // owed) too. The server reads Hermes again right before it would go out.
  const steer = async (row, { quietly = false } = {}) => {
    if (!quietly) refocus()
    if (held.current.blocked && row.turn && row.turn === held.current.turn) {
      setNotice({ id: row.id, text: steerOutcome({ status: 'refused', reason: 'waiting' }).notice })
      return
    }
    if (!quietly) setNotice(null)
    setSteers(current => ({ ...current, [row.id]: { phase: 'steering' } }))
    let outcome
    try {
      const answer = await api.post(messagePath(dest, pinned, row.id), steerBody(row, newKey()))
      outcome = steerOutcome(answer)
      if (answer?.reason === 'waiting' && row.turn) held.current.heldOn(row.turn)
    } catch (error) {
      outcome = steerOutcome(null, error)
    }
    setSteers(({ [row.id]: _, ...rest }) => (outcome.phase ? { ...rest, [row.id]: { phase: outcome.phase, can: outcome.can, turn: outcome.turn, answered: mark() } } : rest))
    if (outcome.gone) {
      setRemoved(current => [...current, row.id])
      if (row.key) setOutbox(rows => outboxWith(rows, row.key, null))
    }
    if (outcome.notice) setNotice({ id: row.id, text: outcome.notice })
  }

  const retry = row => {
    post(row.key, row.text)
    refocus()
  }

  const rows = queueRows(chat?.queue, outbox, removed, steers)
  // The message open in the box as the list has it now.
  const openRow = editing && rows.find(row => row.id === editing.id)
  // A queue read and transcription can arrive in one render. Use that read before
  // appending anything to the draft that replaces a departed edit.
  useEffect(() => {
    if (!editTranscript) return
    setEditTranscript(null)
    if (openRow?.id !== editTranscript.id || editing?.busy || editing?.unsure) return
    setUntouched(false)
    setText(current => withWords(current, editTranscript.words))
  }, [editTranscript, openRow?.id, editing])
  const saved = Boolean(editing) && rows.some(row => row.key === editing.key)
  useEffect(() => {
    // An edit kept from an earlier popup is judged by a read, never by the empty list before
    // one lands.
    if (!editing || editing.busy || openRow || asked === undefined) return
    // It left the line while it was open here. A save that did land shows as the message that
    // edit made, and what was typed before comes back.
    if (saved) {
      release()
      restore(editing.was)
      setNotice(current => (current?.id === editing.id ? null : current))
      return setEditing(null)
    }
    // A save that is out, or got no answer, may still have landed: no read that merely omits
    // the old message says it did not. Its words stay the save's own, never a new draft, until
    // Save asks again under the same key or the person dismisses it (C37).
    if (editing.unsure) return
    // Otherwise changed words stay in the box as a new message, and what was typed before comes
    // back after them.
    if (latest.current.text === editing.text) restore(editing.was)
    else {
      park(editing.was)
      setNotice({ id: editing.id, text: 'That message is no longer waiting.' })
    }
    setEditing(null)
  }, [editing, saved, openRow?.id, asked]) // eslint-disable-line react-hooks/exhaustive-deps
  // A box left empty gives back the newest draft an ended edit pushed aside, with its files:
  // emptied by hand, by Remove, or by that edit's message starting once its words were cleared.
  // Nothing typed or added is lost. A box that still has files keeps them, and a file still being
  // read is waited for, so the draft's files never mix with it.
  useEffect(() => {
    if (editing || text !== '' || files.length || !parked.length || readingNow || reading.current) return
    restore(parked.at(-1))
    setParked(parked.slice(0, -1))
  }, [editing, text, files, parked, readingNow]) // eslint-disable-line react-hooks/exhaustive-deps

  const now = editing ? 'editing' : 'working'
  const table = COMPOSER_MODES[now]
  // Files still being read count as in the box: the round button sends (it never turns to Stop
  // under a press), Enter waits for them, and there is no Steer.
  const filled = attached || (readingNow && !editing)
  const steerable = !filled && !slashCommand(said) && steerableText(said)
  const named = chat?.running && chat?.turn ? chat.turn : null
  // Asked only while something could go into the turn shown running: words in the box, a
  // waiting row offered Steer (with the box empty too), or Steer from the box still sending.
  const couldSteer = (table.beside === 'steer' && steerable) || rows.some(row => row.can.includes('steer')) || outbox.some(entry => entry.steer && entry.phase === 'sending')
  const [blocked, heldOn] = useTurnBlocked(api, dest, pinned, couldSteer ? named : null, table.beside === 'steer' && steerable)
  held.current = { turn: named, blocked, heldOn }
  const round = roundButton(now, { empty: !said && !filled, canStop: Boolean(stopSlot), running: Boolean(named), steerable, blocked })
  const steerShown = steerButton(now, { empty: !said && !filled, running: chat?.running, steerable, blocked })
  // While it waits, no row offers Steer, by button or by Enter; Edit and Remove stay.
  const offered = blocked ? rows.map(row => (row.can.includes('steer') ? { ...row, can: row.can.filter(can => can !== 'steer') } : row)) : rows
  // What the keys act on: never a row whose Remove is on its way.
  const reach = offered.filter(row => !removing.has(row.id))
  const slash = useSlashMenu({
    read: () => (conversation ? api.get(chatCommandsPath(dest, pinned, conversation)) : null),
    scope: conversation,
    text,
    enabled: !editing && !commanding && !mentions.open,
    onPick: value => {
      setText(value)
      setUntouched(false)
      setBrowsing(null)
    }
  })
  const onKeyDown = event => {
    if (event.key === 'Escape' && dictating) return onEscape(event)
    if (mentions.onKeyDown(event) || slash.onKeyDown(event)) return
    void pressKey(event, { mode: now, text, rows: reach, editing, history, browsing, coarse: coarsePointer(), attached: filled || (!editing && reading.current > 0) }, actions)
  }
  // A box emptied by hand gives back a draft an ended edit pushed aside: nothing typed is lost.
  const onChange = event => {
    mentions.track(event.target)
    setUntouched(false)
    setText(event.target.value)
  }
  // The rows the box's keys reach, so their buttons name the key: Up opens the newest message
  // that can be edited, and Enter steers the first one Hermes would take.
  const blank = text === '' && !editing && !filled
  const keys = {
    edit: blank ? (reach.findLast(row => row.can.includes('edit'))?.id ?? null) : null,
    steer: blank && table.empty === 'steer' ? (reach.find(row => row.can.includes('steer'))?.id ?? null) : null
  }
  const onRow = Boolean(notice) && rows.some(row => (row.id ?? row.key) === notice.id)
  return (
    <section aria-label="Message Hermes" className="rk-composer-wrap rk-say" onKeyDown={onEscape} {...drop.handlers} {...(editing || slash.open || dictating || mentions.open ? { [KEEPS_ESCAPE]: '' } : {})}>
      {beside && (
        <StopSlotContext.Provider value={setStopSlot}>
          <div className="rk-say-beside">{beside}</div>
        </StopSlotContext.Provider>
      )}
      {notice && !onRow && (
        <p className="rk-composer-note" data-tone="danger" role="alert">
          {notice.text}
        </p>
      )}
      {answer && <CommandAnswer answer={answer} onClose={() => setAnswer(null)} onOpen={answer.kind === 'hermes' && onOpenChat ? () => onOpenChat(answer.typed, answer.chat) : null} opening={opening} />}
      <div className="rk-say-dock">
        <QueueSection
          busy={removing}
          copy={copy}
          editing={editing?.id ?? null}
          keys={keys}
          notice={notice}
          onEdit={openEdit}
          onRemove={row => void remove(row)}
          onRetry={retry}
          onSteer={row => void steer(row)}
          rows={offered}
          states={ROW_STATES}
          steerCost={STEER_COST}
        />
        <ComposerField
          above={
            <>
              {mentions.list}
              <VoiceStrip dictation={dictation} />
              {editing ? <EditBanner busy={editing.busy} canSave={Boolean(said)} copy={copy} onCancel={cancelEdit} onSave={() => void submit()} /> : <AttachmentPills blobs={blobs} copy={copy} files={files} onRemove={removeFile} />}
            </>
          }
          drawer={slash.drawer && <CompletionDrawer copy={copy} {...slash.drawer} />}
          field={field}
          fieldProps={{ ...mentions.fieldProps, ...slash.fieldProps }}
          label={table.label}
          leading={<AttachButton copy={copy} disabled={Boolean(editing || commanding)} onFiles={addFiles} onPasteImage={canReadClipboard ? pasteImage : null} />}
          maxLength={LIMIT}
          onChange={onChange}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          placeholder={table.placeholder}
          readOnly={locked}
          value={text}
        >
          {pills}
          <MicButton dictation={dictation} disabled={locked} />
          {steerShown && (
            <Tip label={copy.steer} side="top">
              <button aria-label={copy.steer} className={`rk-steer ${sdk.GHOST_ICON_BTN ?? ''}`} disabled={said.length > LIMIT} onClick={steerTyped} onMouseDown={event => event.preventDefault()} type="button">
                <Codicon name="debug-step-over" size="0.875rem" />
              </button>
            </Tip>
          )}
          {queueButton(round) && (
            <Tip label={<KeyTip keys={['↵']} label={copy.queueMessage} />} side="top">
              <button aria-label={copy.queueMessage} className={`rk-queue-send ${sdk.GHOST_ICON_BTN ?? ''}`} disabled={said.length > LIMIT || waits} onClick={() => clickSend('queue')} onMouseDown={event => event.preventDefault()} type="button">
                {Layers ? <Layers aria-hidden /> : <Codicon name="layers" size="0.875rem" />}
              </button>
            </Tip>
          )}
          {round === 'stop' ? (
            <RoundButton disabled={stopSlot.busy || guarded} kind="stop" label={stopSlot.busy ? 'Stopping…' : copy.stop} onClick={() => void stopSlot.stop()} spinning={stopSlot.busy} tip={STOP_TIP} />
          ) : round === 'redirect' ? (
            <RoundButton disabled={said.length > LIMIT || waits} label={copy.redirect} onClick={() => clickSend('redirect')} />
          ) : (
            <RoundButton disabled={(!said && !filled) || Boolean(editing?.busy || commanding) || waits} keys={['↵']} label={copy[table.send]} onClick={() => clickSend()} spinning={Boolean(editing?.busy || commanding)} />
          )}
        </ComposerField>
      </div>
      <DropSheet copy={copy} over={drop.over} />
    </section>
  )
}
