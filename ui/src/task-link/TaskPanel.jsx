// The exact task behind a stable link, as a conversation (design option A): status pill and header,
// then the thread (system lines, Hermes messages, your replies), the reminder's notes and details in
// a disclosure, and a chat composer in the footer. The Desktop task dialog and the browser page both
// render it; each passes its own `api` transport (get/post JSON) and sign-in handler.
// Contracts: reminders_kanban/api/task-links-contract.md, attention-contract.md.
import { Button, Codicon, GlyphSpinner, Loader, MessageTextContent, Tip } from '@hermes/plugin-sdk'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import {
  classifyLinkError,
  draftKey,
  inputMode,
  LINK_PROBLEMS,
  liveActivity,
  NO_TASK,
  formatElapsed,
  hostBehind,
  nextSubmission,
  occurrenceHolds,
  pendingReply,
  resultTexts,
  settledSubmission,
  arrivalLine,
  resolverPath,
  chatOf,
  chatPath,
  scrollKey,
  scrollPlan,
  followPlan,
  threadLatest,
  FOLLOW_PX,
  sentReply,
  stateInfo,
  submissionOutcome,
  taskView,
  threadOf
} from '../lib/task-link.js'
import { earlierLabel, pickerLabels, pickerTexts } from '../lib/occurrences.js'
import { CONTROLS_WAIT_MS, resultKey, useTaskLink } from './useTaskLink.js'
import { useTaskChat } from './useTaskChat.js'
import { ChatRows, ROUND } from './ChatPreview.jsx'
import { useMessageFiles } from './MessageFiles.jsx'
import { recordFiles } from '../lib/chat-files.js'
import { ResultFiles } from './ResultFiles.jsx'
import { FULL, stamp } from './stamp.js'
import { chatThread, foldRows, latestTurnId, withBoard } from '../lib/turn-fold.js'
import { partialResultId } from '../lib/partial-result.js'
import { useAcceptance } from './useAcceptance.js'
import { useOccurrenceLabels } from '../recurring/labels.js'
import { AskForChangesContext, TaskViewContext } from '../recurring/taskView.js'
import { agentState } from '../lib/placement.js'
import { browserQueuedLabel, conversationHold } from '../lib/reconciliation.js'
import { acceptRefusedPill, currentRefusal, historyFor } from '../lib/recovery.js'
import { RecoveryActions, RecoveryPill, useTaskRecovery } from '../recovery/Recovery.jsx'
import { defineStyles } from '../styles.js'
import { DialogHead, StatusPill } from '../task/shell.jsx'
import { offeredChoices, quickPicker } from '../lib/quick-replies.js'
import { QuickReplies } from './QuickReplies.jsx'
import { coarsePointer, ComposerField, newKey, RoundButton, store } from './ComposerField.jsx'
import { ChatSay } from './ChatSay.jsx'
import { pressKey } from '../lib/composer-keys.js'
import { COMPOSER_MODES, composerMode } from '../lib/composer-mode.js'
import { useComposerCopy } from './host-copy.js'
import { bytes, dataUrl } from '../lib/attachment-bytes.js'
import { admit, attachmentName, heldIds, pictureOf, restoredFiles } from '../lib/attachments.js'
import { AttachButton, AttachmentPills, DropSheet, useAttachmentHold, useClipboardRead, useFileDrop } from './Attachments.jsx'
import { AttachmentChips } from './AttachmentChips.jsx'
import css from './task-link.css'

defineStyles(css)

/**
 * The thread's scroller: the nearest element from the body up that scrolls (the Desktop dialog
 * body, or the web dashboard's page container), else the document. After each render it applies
 * scrollPlan to the thread's newest message (latest, threadLatest), and on every scroll and size
 * change it applies followPlan, so a follower stays at the bottom however the thread or its footer
 * changes. It remembers the position per task for the session and reports whether newer messages
 * arrived below the view (for "Jump to latest").
 */
function useThreadScroll(body, key, latest, sent, finished) {
  const state = useRef(null)
  useLayoutEffect(() => {
    state.current = { opened: false, latest: null, sent: null, following: true, range: null }
    setBehind(false)
  }, [key])
  const sizes = useRef(null)
  const [behind, setBehind] = useState(false)
  const scroller = useCallback(() => {
    for (let node = body.current; node && node !== document.body; node = node.parentElement) {
      const overflow = getComputedStyle(node).overflowY
      if (overflow === 'auto' || overflow === 'scroll') return node
    }
    return document.scrollingElement
  }, [body])
  // Where the view is now: within FOLLOW_PX of the bottom follows, further up reads.
  const mark = useCallback(el => {
    const current = state.current
    current.range = el.scrollHeight - el.clientHeight
    current.following = current.range - el.scrollTop <= FOLLOW_PX
    if (current.following) setBehind(false)
  }, [])
  const toBottom = useCallback(() => {
    const el = scroller()
    if (el) {
      el.scrollTop = el.scrollHeight
      state.current.range = el.scrollHeight - el.clientHeight
    }
    state.current.following = true
    setBehind(false)
  }, [scroller])
  // Your scroll (scrolled), or a size change in the thread, its footer or the window.
  const settle = useCallback(scrolled => {
    const el = scroller()
    const current = state.current
    if (!el || !current.opened) return
    const range = el.scrollHeight - el.clientHeight
    const next = followPlan({ following: current.following, range, last: current.range, gap: range - el.scrollTop, scrolled })
    current.range = range
    current.following = next.following
    if (next.pin) el.scrollTop = el.scrollHeight
    if (next.following) setBehind(false)
    if (!scrolled) return
    // A follower is saved as at the end, which a narrower window or a grown answer moves.
    session.write(key, next.following ? 'end' : Math.round(el.scrollTop))
    session.write(`${key}:latest`, current.latest)
  }, [key, scroller])
  // Each block in the body (the thread grows as rows come and pictures load) is watched once.
  const watch = useCallback(() => {
    const watcher = sizes.current
    if (!watcher || !body.current) return
    for (const node of body.current.children) {
      if (watcher.seen.has(node)) continue
      watcher.seen.add(node)
      watcher.observer.observe(node)
    }
  }, [body])

  useEffect(() => {
    if (!body.current) return undefined
    const el = scroller()
    const target = el === document.scrollingElement ? window : el
    const onScroll = () => settle(true)
    target.addEventListener('scroll', onScroll, { passive: true })
    // The scroller's own size (a taller footer or box, the window), the body and the panel around
    // it (the browser page's sticky footer), and the body's blocks.
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => settle(false)) : null
    for (const node of new Set([el, body.current, body.current.parentElement])) if (node && observer) observer.observe(node)
    sizes.current = observer ? { observer, seen: new WeakSet() } : null
    watch()
    return () => {
      target.removeEventListener('scroll', onScroll)
      observer?.disconnect()
      sizes.current = null
    }
  }, [body, scroller, settle, watch])

  useLayoutEffect(() => {
    watch()
    const el = scroller()
    const current = state.current
    if (!el || !latest) return
    // A place saved earlier holds only while the thread is the one you left: with a newer message
    // since (a question, a result, a revised answer), the task opens at the newest instead.
    const at = current.opened || session.read(`${key}:latest`) !== latest ? null : session.read(key)
    const saved = at == null || at === 'end' ? at : Number(at)
    const plan = scrollPlan({
      opened: current.opened,
      saved,
      sent: Boolean(sent) && sent !== current.sent,
      newer: latest !== current.latest,
      following: current.following,
      finished
    })
    current.opened = true
    current.latest = latest
    current.sent = sent
    if (plan === 'bottom' || saved === 'end') toBottom()
    else if (plan === 'top' || plan === 'restore') {
      el.scrollTop = plan === 'top' ? 0 : saved
      mark(el)
    } else if (plan === 'behind') {
      // The thread changed without a scroll event. The reading position now belongs to this answer.
      session.write(key, Math.round(el.scrollTop))
      session.write(`${key}:latest`, latest)
      setBehind(true)
    }
  })

  const jump = () => {
    toBottom()
    // Closing the popup can cancel the browser's pending scroll event.
    session.write(key, 'end')
    session.write(`${key}:latest`, state.current.latest)
  }
  return { behind, jump }
}

const session = {
  read(key) {
    try {
      return sessionStorage.getItem(key)
    } catch {
      return null
    }
  },
  write(key, value) {
    try {
      sessionStorage.setItem(key, String(value))
    } catch {
      // Private window or blocked storage: the position just isn't remembered.
    }
  }
}

// How many chat reads in a row may reread a task still reading Working after its chat settled.
const SETTLED_READS = 5

const PROBLEM_PILLS = {
  sign_in: ['Sign in needed', 'muted'],
  wrong_owner: ['Different Hermes', 'muted'],
  wrong_profile: ['Different profile', 'muted'],
  not_found: ['Not found', 'muted'],
  unavailable: ["Can't reach Hermes", 'danger'],
  backend_missing: ['Plugin off', 'danger']
}

function pillFor(load) {
  if (load.view) return <StatusPill label={load.view.info.label} tone={load.view.info.tone} />
  if (load.phase === 'problem') {
    const [label, tone] = PROBLEM_PILLS[load.problem] ?? PROBLEM_PILLS.unavailable
    return <StatusPill label={label} tone={tone} />
  }
  return null
}

/**
 * dest: { owner, link, profile, occurrence, url } from parseTaskLink.
 * api: { get(path), post(path, body) } resolving JSON, rejecting like ctx.rest ("<status>: <body>").
 * title: the host's heading element. meta: meta pills or null. details: the reminder's notes and
 * properties, shown in a disclosure, or null. onOpen({ shown, chatOccurrence, taskId, draft, expect }): Open in Hermes
 * (Desktop only): opens the task's chat in the app, or its web page for a task with no chat; resolves
 * to a notice to show when it can't (lib/open-chat.js). Shown when the task has a web page, or a chat
 * and canOpenChat (the Desktop has host.openSession).
 * onSignIn: sends the user to sign in, keeping this destination. onClose: shows a close button.
 * footer: extra actions shown in the footer while there is no composer (Desktop board actions).
 * queuedLabel: the board's wait reason for queued work ("Waiting for a free slot"), when it knows one.
 * onOccurrence(id|null): lets the page keep the chosen occurrence in its address.
 * pill: replaces the task's status pill (a repeating reminder's next occurrence is not this task).
 * earlier: the task is an earlier occurrence of the reminder shown, so it reads as history (true,
 * or that occurrence's date when the page already knows it). upcoming: the line after that
 * history for the occurrence shown ("Nov 8 · Not started"). paused: what paused the task, as its
 * live line. knownLabels: occurrence names the page already knows, until its own read answers.
 * previous: { key, date } of the run a Run again replaced, shown as history above this one.
 * repeating: false for a one-off reminder, whose picker entries are runs, not occurrences.
 * recovery: { row, refresh?, onRepair?, onBilling? } — the task's delegation row, for ticket 17's recovery
 * states: they take the pill, the live line and a footer action (ui/src/recovery/).
 * hostState: the task's state as the host last read it (the board card's, the browser page row's).
 * When this read sees the run fail first, the pill keeps that until the host's read has the failure
 * with its actions (recovery.refresh, or the board's reread, asks for that read at once).
 */
export function TaskConversation({ api, autoFocus, canOpenChat = false, composerPills: Pills = null, dest, details, earlier = false, footer, headActions = null, hold = null, hostState = null, knownLabels = null, occurrenceRows = null, meta, onClose, onOccurrence, onOpen, onSignIn, onTitle, openFile = null, paused = null, pill, previous = null, queuedLabel, recovery = null, repeating = true, title, upcoming = null }) {
  const { load, attention, refresh, setOccurrence } = useTaskLink(dest, api, onTitle, recovery?.row)
  const view = load.view
  // A send or Accept rereads the occurrence it answered, and nothing once another is chosen.
  const reread = () => refresh({ of: load.occurrence })
  const acceptance = useAcceptance(api, reread)
  const receipt = acceptance.forTask(view?.taskId)
  const fetchedLabels = useOccurrenceLabels(api, view, earlier)
  const labels = pickerLabels(knownLabels ? { ...knownLabels, ...fetchedLabels } : fetchedLabels, view)
  // A repeating reminder's occurrence whose own row isn't at this question or review (paused, or
  // asking whether it was checked off) keeps the board's occurrence footer instead of a composer.
  const heldOnBoard = occurrenceHolds(inputMode(view), attention.occurrence)
  const held = conversationHold(view, { hold, recoveryRow: recovery?.row ?? null, occurrenceRows }, agentState)
  // Hermes refuses a reply while the reminder is held or Reminders can't be read: the footer (its
  // reason and Stop) shows instead of a reply box that can't send. A result keeps its Accept.
  const mode = heldOnBoard || (held?.blocks && inputMode(view) === 'reply') ? null : inputMode(view)
  // The board knows a queued task waits for a slot; Hermes only sees it parked (scheduled), which it
  // reports as paused. When the board says queued, the pill and the live line say what the card says.
  // A recovering task (a usage wait, an empty balance, a failed attempt) says why, not "queued".
  const rec = useTaskRecovery(recovery, view)
  // The browser page has no card: it reads the same wait from its own row, so a task that is only
  // waiting its turn never reads "Paused" there.
  const queuedText = queuedLabel ?? (!footer && !onClose ? (browserQueuedLabel(view, { recoveryRow: recovery?.row ?? null, occurrenceRows }) ?? undefined) : undefined)
  const boardQueued = !rec && Boolean(queuedText) && (view?.state === 'ready' || view?.state === 'paused')
  // One refusal of the result on screen, from whichever read has it (currentRefusal): the board's
  // row can be a read behind the task's (a Retry Hermes answered at once, perhaps held again), the
  // feed one behind the row, and an earlier result's refusal never holds a newer one. The header,
  // Retry in Accept's place and what a screen reader hears all follow it.
  const rowRefused = recovery?.row?.accept_refused ?? null
  const shownRefusal = view?.state === 'result' ? currentRefusal(view.resultRun, rowRefused, attention.entry?.accept_refused, attention.occurrence?.refused) : null
  // The feed can answer after the result shows (the view waits for it one second at most): until it
  // answered for this result, nobody knows whether it is held, so Accept waits, the header keeps its
  // last word and nothing says "Result ready" (a refusal the row already names for it still holds).
  const refusalUnknown = mode === 'review' && !shownRefusal && (attention.failed || attention.readFor !== resultKey(view))
  // So a board pill that names another result's refusal gives way too: the header follows the task on screen.
  const staleBoard = Boolean(view && rowRefused) && !(view.state === 'result' && currentRefusal(view.resultRun, rowRefused))
  const boardPill = staleBoard ? null : pill
  // Hermes ended the run, but the host's read hasn't seen it: "Stopped before finishing" would show
  // without its Retry and Ask for changes (#230). The pill keeps the host's word and the host reads
  // again now, once per run, so the label and its actions arrive together from the host's one read.
  const behind = !rec && !boardPill ? hostBehind(view, hostState) : null
  const askedHost = useRef(null)
  useEffect(() => {
    if (!behind) return
    const asked = `${view.taskId}:${view.attempts.length}`
    if (askedHost.current === asked) return
    askedHost.current = asked
    if (recovery?.refresh) void recovery.refresh()
    else window.dispatchEvent(new CustomEvent('rk:attention-event', { detail: { taskIds: [view.taskId] } }))
  }, [behind, view?.taskId, view?.attempts.length]) // eslint-disable-line react-hooks/exhaustive-deps
  // The live line; a stopped task whose Run again was refused says why there instead.
  const live = view ? liveActivity(view, { queued: boardQueued, queuedLabel: queuedText, pausedLabel: paused, boardFooter: Boolean(footer || onClose) }) : null
  // A task held on its reminder or waiting for Reminders says so, never "Working" or "Paused"
  // (ticket 25), on the current occurrence only, never under an earlier one's history. Desktop
  // passes it from the card; the browser page derives it from its one-off row or, for a repeating
  // reminder, the row of the occurrence on screen (GET /occurrences).
  // The browser page has no board footer and no card: a hold that blocks replies names itself in
  // the pill and says what happens next under the thread, as the Desktop footer does.
  const browserHold = Boolean(held?.blocks) && !footer && !onClose
  const liveLine = held ?? (rec ? rec.notice : paused && view?.state === 'stopped' ? { kind: 'notice', label: paused, since: null } : live)
  // Replies appear immediately until the task's own copy arrives on the next read, and only on the
  // thread they answered: an answer that lands after another occurrence is on screen stays there.
  const [sentTo, setSent] = useState(null)
  const sent = sentTo && sentTo.scope === sentScope(view) ? sentTo : null
  // The task's Hermes chat (ticket 04), folded like T3 Code's turns. A task with no chat (from
  // before chats) keeps the thread built from its attempts and comments.
  const chatVersion = view ? `${view.taskId}:${view.state}:${view.attempts.length}:${view.comments.length}:${view.resultRun ?? ''}` : null
  // The chat of the occurrence on screen (a repeating reminder's earlier one, or the current one).
  const chatOccurrence = view ? (view.selectedOccurrence === view.currentOccurrence ? null : view.selectedOccurrence) : (dest.occurrence ?? null)
  const chatRead = useTaskChat(
    dest,
    api,
    chatOccurrence,
    chatVersion,
    view?.state === 'active',
    view?.taskId ?? null
  )
  const readChat = view && chatRead.chat?.taskId === view.taskId ? chatRead.chat : null
  // Where a chat message's file previews are read from (MessageFiles.jsx): the chat on screen.
  const chatFiles = useMemo(() => ({ api, dest, occurrence: chatOccurrence, openFile }), [api, dest, chatOccurrence, openFile])
  // Once the task's own record stood in for a chat that missed its second (below), it keeps the
  // thread for that conversation: a chat that lands later never swaps what the reader has. The chat
  // takes the thread back only when it answers within a second of the task changing (a new
  // message or state), while the thread changes anyway.
  const [standIn, setStandIn] = useState(null)
  const onRecord = Boolean(view) && standIn === chatRead.key
  const changedAt = useRef(0)
  useEffect(() => {
    changedAt.current = Date.now()
  }, [chatVersion])
  const caughtUp = Boolean(readChat) && chatRead.version === chatVersion
  useEffect(() => {
    if (onRecord && caughtUp && Date.now() - changedAt.current <= CONTROLS_WAIT_MS) setStandIn(null)
  }, [onRecord, caughtUp])
  const chat = onRecord ? null : readChat
  // Accept takes the result on screen (view.resultRun): with the chat shown, that is the chat's,
  // so Accept waits until the chat was read after the task read that named the result.
  const chatBehind = Boolean(chat) && chatRead.version !== chatVersion
  const [unfolded, setUnfolded] = useState(() => new Set())
  // Expansion lives in memory only and clears when a new turn starts (or another task shows).
  const newestTurn = chat ? latestTurnId(chat.entries) : null
  useEffect(() => setUnfolded(new Set()), [newestTurn, chatRead.key])
  // A stop reads as yours only once the board verified it (ADR 004), never from the chat's own
  // interruption marker; while it is still clearing, the chat reads as working, like the board.
  const stops = { verified: new Set((view?.attempts ?? []).filter(attempt => attempt.stopProgress === 'verified' && attempt.request).map(attempt => attempt.request)), latest: view?.attempts?.[0]?.stopProgress ?? null }
  // The board's own lines that are not in Hermes' chat (an Accept, a stop's cancelled messages),
  // and the results it took, so the chat reads with the thread's labels.
  // A run that ended before finishing labels its last words Partial result (lib/partial-result.js).
  const partial = chat ? partialResultId(view.attempts, chat.entries, { running: chat.running }) : null
  // It is marked first, so it never also claims a result's label (withBoard).
  const chatRows = chat ? withBoard(foldRows(chat.entries, { running: chat.running, expanded: unfolded, stops }).map(row => (row.id === partial ? { ...row, partial: true } : row)), threadOf(view).filter(item => item.board).map(item => ({ ...item, accepted: item.board === 'accepted' })), resultTexts(view)) : null
  const toggleFold = useCallback(id => setUnfolded(current => {
    const next = new Set(current)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  }), [])
  // The board's result is up for review (Accept offered, not refused): only then is a finish
  // handback a result, for the screen reader too. Unknown (null) until the feed answered for it.
  const resultReady = refusalUnknown ? null : mode === 'review' && !shownRefusal && !(receipt?.phase === 'failed' && receipt.refused)
  const thread = !view ? [] : chat ? chatThread(chat.entries, { resultReady }) : historyFor(threadOf(view), rec)
  const pending = pendingReply(sent, thread)
  const body = useRef(null)
  const [detailsOpen, setDetailsOpen] = useState(false)
  // Like a chat (the council's spec, scrollPlan): scrolls the view only, focus stays where it is.
  // An opened fold's rows are left out, so expanding never reads as new messages.
  const shownRows = chatRows ? chatRows.filter(row => !row.folded) : thread
  const extraRows = (pending ? 1 : 0) + (receipt ? 1 : 0)
  // The chat shows its own "Working for" row while Hermes runs its turn, and once the chat has
  // settled past the board's run the board's "Working" line is stale (its next read moves it on).
  const chatSettled = Boolean(chat) && !chat.running && (chat.entries.at(-1)?.at ?? 0) >= (liveLine?.since ?? Infinity)
  // While a stop clears, the chat's newest turn shows that Working row itself.
  const shownLive = liveLine?.kind === 'working' && (chat?.running || chatSettled || (stops.latest === 'stopping' && chat?.entries?.length)) ? null : liveLine
  // When Hermes finishes a turn, reread the task now instead of at its next poll.
  const wasRunning = useRef(false)
  useEffect(() => {
    if (wasRunning.current && readChat && !readChat.running) void refresh({ quiet: true })
    wasRunning.current = Boolean(readChat?.running)
  }, [readChat?.running]) // eslint-disable-line react-hooks/exhaustive-deps
  // A turn can start and end between two chat reads (a Retry Hermes answers at once), so no read
  // saw it running. A chat settled past the run while the task still reads Working is reread with
  // each chat read, a few times (SETTLED_READS), until the task moves on; then its poll goes on.
  const settledPast = useRef({ since: null, reads: 0 })
  const workingPast = view?.state === 'active' && chatSettled
  useEffect(() => {
    if (!workingPast) return
    const since = liveLine?.since ?? null
    if (settledPast.current.since !== since) settledPast.current = { since, reads: 0 }
    if (settledPast.current.reads >= SETTLED_READS) return
    settledPast.current.reads += 1
    void refresh({ quiet: true })
  }, [workingPast, chatRead.asked]) // eslint-disable-line react-hooks/exhaustive-deps
  // A read that failed before any answer waits out the same second (#230): a good read within it
  // shows the chat, and after it the record stands in, so a later good read never swaps the thread.
  const waitingForChat = Boolean(view) && !onRecord && (chatRead.phase === 'loading' || chatRead.phase === 'failed' || (Boolean(chatRead.chat) && !readChat))
  // The thread and its reply controls wait for the chat together, so a question's choices show with
  // its words, but never longer than a second: then the task's own thread stands in (standIn), and a
  // slow chat read never keeps Reply or Accept away.
  useEffect(() => {
    if (!waitingForChat) return undefined
    const timer = setTimeout(() => setStandIn(chatRead.key), CONTROLS_WAIT_MS)
    return () => clearTimeout(timer)
  }, [waitingForChat, chatRead.key])
  const threadShown = !waitingForChat
  // Accept is your action like a send: its saving line, and a failure's reason, come into view.
  // The first placement waits for the thread on screen (the chat, or the record standing in).
  // A task with nothing waiting on you opens at the top; one Hermes works on opens at its newest.
  const scroll = useThreadScroll(body, scrollKey(dest, view?.selectedOccurrence ?? null), view && threadShown && shownRows.length + extraRows ? threadLatest(shownRows, extraRows) : null, receipt ? `receipt:${receipt.phase}` : sent, !mode && view?.state !== 'active')

  // Right under the thread it answers (before any next-occurrence line), where the view is pinned:
  // a failed Accept explains itself in full, in sight.
  // Accept refused for good: the reason stays under the result (from the task's row after a
  // reopen), and Retry takes Accept's place.
  // A repeating reminder's occurrence has no delegation row: its own /occurrences row carries the
  // refusal, and Retry goes to that occurrence (recurring-contract.md retry).
  const refusal = receipt?.phase === 'failed' && receipt.refused ? receipt.message : (shownRefusal?.reason ?? null)
  // The pill says what the card says the moment Accept is refused, not "Result ready" until the board rereads.
  const refusedPill = acceptRefusedPill(shownRefusal ?? (view?.state === 'result' && receipt?.phase === 'failed' && receipt.refused ? { reason: receipt.message } : null))
  const retryRec = refusal && shownRefusal
    ? { action: 'retry', control: 'retry', runId: shownRefusal.run_id, row: recovery?.row ?? null, occurrenceKey: recovery?.row ? null : attention.occurrence?.key ?? null, occupied: false }
    : null
  const receiptLine = !receipt && refusal ? (
    <div className="rk-tl-notice" role="status">
      <span>{refusal}</span>
    </div>
  ) : (
    receipt &&
    (receipt.phase === 'failed' ? (
      <div className="rk-tl-notice" role="alert">
        <span>{receipt.message}</span>
      </div>
    ) : (
      <div role="status">
        <ActivityLine glyph={receipt.phase === 'confirmed' ? 'check' : undefined} label={receipt.message} />
      </div>
    ))
  )

  const choose = id => {
    const next = id === view?.currentOccurrence ? null : id
    // A reply just sent belongs to the occurrence it answered, not the one now shown.
    setSent(null)
    setOccurrence(next)
    onOccurrence?.(next)
  }

  // Open in Hermes: while the open is in flight the button waits; a failure says why in the popup.
  const [opening, setOpening] = useState(false)
  const [openNotice, setOpenNotice] = useState(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => void (mounted.current = false)
  }, [])
  // The task and occurrence on screen: a notice belongs to the one it was asked for.
  const openFor = `${view?.taskId ?? ''}:${chatOccurrence ?? ''}`
  const shownFor = useRef(openFor)
  shownFor.current = openFor
  useEffect(() => setOpenNotice(null), [openFor])
  // draft: a command that runs in Hermes, left in the chat's box there (ChatSay.jsx), only while
  // the task's chat is still `expect`, the one it was typed for.
  const openChat = async (draft = null, expect = null) => {
    const asked = openFor
    setOpening(true)
    setOpenNotice(null)
    let notice = null
    try {
      notice = await onOpen({ shown: view?.selectedOccurrence ?? null, chatOccurrence, taskId: view?.taskId ?? null, draft, expect })
    } finally {
      if (mounted.current) {
        setOpening(false)
        if (shownFor.current === asked) setOpenNotice(notice ?? null)
      }
    }
  }
  // A partial result: what to change is typed in the task's Hermes chat (ADR 004).
  const ask = partial && onOpen && canOpenChat && chat.session ? () => void openChat() : null
  // A deleted chat keeps the button, so the click can say why it can't open. A chat opens only on
  // a Desktop that can open one (canOpenChat); otherwise only a web page does.
  const chatMissing = Boolean(view) && chatRead.missing && chatRead.chat === null
  const openButton = onOpen && (dest.url || (canOpenChat && (readChat?.session || chatMissing))) ? (
    <Button className="rk-tl-open" disabled={opening} onClick={() => void openChat()} size="xs" variant="ghost">
      Open in Hermes
    </Button>
  ) : null
  // Message Hermes while the task works in its chat (task chat parity): offered by the server
  // (`say`), on the current occurrence, and not while the reminder holds it or a recovery speaks
  // for it. The box is there from the first paint while the chat read is out, slow or failed, and
  // goes only when a read lands that says the task has no chat (never bound, or deleted since).
  // What waits above the box follows the latest good chat read (readChat), even while the task's
  // own record stands in for the thread. On Desktop the footer's Stop is the box's round button.
  const chatLanded = chatRead.phase === 'ready'
  const say = Boolean(view) && !mode && !view.historical && view.actions.includes('say') && !(chatLanded && !chatRead.chat) && !held?.blocks && !rec
  const boardFoot = !mode && Boolean(footer || recovery)
  const boardActions = (
    <TaskViewContext.Provider value={view}>
      <AskForChangesContext.Provider value={ask}>{footer}</AskForChangesContext.Provider>
    </TaskViewContext.Provider>
  )
  // Send and Remove name the occurrence on screen, so a reminder that moved on meanwhile refuses
  // them (closed) instead of taking them into the task that replaced it.
  const pinned = view ? (view.occurrences.length ? view.selectedOccurrence : chatOccurrence) : null
  // The regular chat's model and effort pills, first in the box's controls in every mode with a
  // box (ticket 06): Desktop hands them in (composerPills, ChatModel.jsx), and only for a task
  // whose chat the last good read found.
  const pills = Pills && view && readChat ? <Pills api={api} chat={readChat.session ?? null} dest={dest} key={view.taskId} occurrence={pinned} running={Boolean(readChat.running)} /> : null
  // A slash command that runs in Hermes opens the task's chat there with the command in its box.
  const openWith = onOpen && (dest.url || canOpenChat) ? (draft, expect) => void openChat(draft, expect) : null
  const sayBox = say ? <ChatSay api={api} asked={chatLanded ? chatRead.asked : undefined} autoFocus={autoFocus} beside={boardFoot ? boardActions : null} chat={readChat} chatId={readChat?.id ?? null} dest={dest} key={view.taskId} occurrence={chatOccurrence} onOpenChat={openWith} opening={opening} pills={pills} pinned={pinned} taskId={view.taskId} /> : null
  // Confirmed holds the pill only until the reread: after it the task's own state (Done, or the next occurrence's) shows.
  const statePill = (receipt?.phase === 'saving' || (receipt?.phase === 'confirmed' && mode)) ? <StatusPill label="Accepted" tone="done" /> : refusedPill ? <StatusPill {...refusedPill} /> : rec ? <RecoveryPill rec={rec} /> : (boardPill ?? (browserHold ? <StatusPill label={held.pill} tone={held.kind === 'held' ? 'attention' : 'muted'} /> : boardQueued ? <StatusPill label={queuedText} tone="agent" /> : behind ? <StatusPill {...stateInfo(behind)} /> : pillFor(load)))
  // Until the feed answered for the result on screen, the header keeps its last word for this task
  // (Working, after a Retry) instead of "Result ready", as it does while the host is a read behind.
  const lastPill = useRef(null)
  if (!refusalUnknown) lastPill.current = { taskId: view?.taskId ?? null, pill: statePill }
  const headerPill = refusalUnknown ? (lastPill.current?.taskId === view.taskId ? lastPill.current.pill : boardPill) : statePill
  const end = headActions || openButton ? (
    <>
      {headActions}
      {openButton}
    </>
  ) : null

  return (
    <>
      <DialogHead
        end={end}
        meta={
          meta || details ? (
            <div className="rk-tl-meta-row">
              {meta}
              {details && (
                <Button
                  aria-controls="rk-tl-details"
                  aria-expanded={detailsOpen}
                  className="rk-tl-details-toggle"
                  onClick={() => {
                    setDetailsOpen(open => !open)
                    if (body.current) body.current.scrollTop = 0
                  }}
                  size="xs"
                  variant="text"
                >
                  Notes and details
                  <Codicon className="rk-tl-details-caret" name="chevron-down" size="0.75rem" />
                </Button>
              )}
            </div>
          ) : null
        }
        onClose={onClose}
        pill={headerPill}
        title={title}
      />
      <div className="rk-task-body rk-tl-body" data-selectable-text="true" ref={body}>
        {details && detailsOpen && (
          <section aria-label="Notes and details" className="rk-tl-details-body" id="rk-tl-details">
            {details}
          </section>
        )}
        {view && view.occurrences.length > 1 && (
          <div className="rk-tl-occurrences">
            <OccurrencePicker labels={labels} onChoose={choose} repeating={repeating} view={view} />
          </div>
        )}
        {load.phase === 'stale' && (
          <div className="rk-tl-notice" role="status">
            <span>
              {load.problem === 'sign_in'
                ? `Signed out. Showing the task as of ${load.readAt}.`
                : `Lost connection to this task. Showing it as of ${load.readAt}.`}
            </span>
            {load.problem === 'sign_in' && onSignIn ? (
              <Button onClick={onSignIn} size="xs" variant="secondary">
                Sign in
              </Button>
            ) : (
              <Button onClick={() => void refresh()} size="xs" variant="secondary">
                Try again
              </Button>
            )}
          </div>
        )}
        {load.phase === 'loading' && (
          <div className="rk-tl-loading">
            <Loader className="rk-tl-loader" label="Loading task" />
          </div>
        )}
        {load.phase === 'problem' && <LinkProblem kind={load.problem} onRetry={() => void refresh()} onSignIn={onSignIn} />}
        {view && previous && <EarlierRun api={api} dest={dest} openFile={openFile} previous={previous} />}
        {view &&
          (view.historical || earlier ? (
            // An earlier occurrence's run, grouped under its date by one hairline, then the one shown.
            <>
              <section aria-label={earlierLabel(labels[view.selectedOccurrence]?.date ?? (typeof earlier === 'string' ? earlier : null), repeating)} className="rk-tl-history">
                <ActivityLine glyph="calendar" label={earlierLabel(labels[view.selectedOccurrence]?.date ?? (typeof earlier === 'string' ? earlier : null), repeating)} />
                {threadShown && <Thread chat={chatRows} files={chatFiles} items={thread} live={shownLive} onToggle={toggleFold} pending={pending} skew={chat?.skew} />}
                {receiptLine}
              </section>
              {upcoming && <ActivityLine glyph="circle-large-outline" label={upcoming} />}
            </>
          ) : (
            <>
              {threadShown && <Thread chat={chatRows} files={chatFiles} items={thread} live={shownLive} onToggle={toggleFold} pending={pending} skew={chat?.skew} />}
              <Arrival items={thread} ready={resultReady} scope={view ? scrollKey(dest, view.selectedOccurrence ?? null) : null} />
              {receiptLine}
              {upcoming && <ActivityLine glyph="circle-large-outline" label={upcoming} />}
            </>
          ))}
      </div>
      {openNotice && (
        <div className="rk-task-foot">
          <div className="rk-tl-notice" role="alert">
            <span>{openNotice}</span>
          </div>
        </div>
      )}
      {scroll.behind && !mode && (
        <div className="rk-task-foot rk-tl-jump-foot">
          <JumpToLatest onJump={scroll.jump} />
        </div>
      )}
      {/* The browser page has no board footer: a question it can't take says where it can be answered. */}
      {browserHold && held.line && (
        <div className="rk-task-foot">
          <p className="rk-composer-note" role="note">
            {held.line}
            {held.kind === 'held' ? ' Stop it in Hermes on your Mac.' : inputMode(view) === 'reply' ? " You can reply once it's back." : ''}
          </p>
        </div>
      )}
      {heldOnBoard && !browserHold && !footer && !onClose && (
        <div className="rk-task-foot">
          <p className="rk-composer-note" role="note">
            This one needs an answer on the board in Hermes on your Mac.
          </p>
        </div>
      )}
      {sayBox && !boardFoot && <div className="rk-task-foot">{sayBox}</div>}
      {boardFoot && (
        <div className="rk-task-foot rk-tl-board-foot">
          {sayBox ?? boardActions}
          {recovery && !mode && (
            <RecoveryActions
              api={api}
              onDone={() => {
                void refresh({ quiet: true })
                void recovery.refresh?.()
              }}
              onAsk={ask ?? undefined}
              onBilling={recovery.onBilling}
              onRepair={recovery.onRepair}
              rec={rec}
              state={view?.state}
            />
          )}
        </div>
      )}
      {mode && threadShown && (
        <div className="rk-task-foot">
          {scroll.behind && <JumpToLatest onJump={scroll.jump} />}
          <Composer
            api={api}
            attention={attention}
            autoFocus={autoFocus}
            carryFrom={draftKey(dest, chatOccurrence, 'say')}
            dest={dest}
            key={`${view.selectedOccurrence}:${mode}`}
            mode={mode}
            onRefresh={reread}
            openFile={openFile}
            accepting={(receipt?.phase === 'saving' || receipt?.phase === 'confirmed')}
            refused={Boolean(refusal)}
            catchingUp={chatBehind || refusalUnknown}
            retry={retryRec}
            // Retry moves on from the refused Accept: its notice and pill go with it, and the
            // board's card rereads now, as after a send, so the header never keeps its old words.
            onRetried={() => {
              acceptance.clear(view.taskId)
              window.dispatchEvent(new CustomEvent('rk:attention-refresh'))
              window.dispatchEvent(new CustomEvent('rk:task-changed'))
            }}
            onAccept={() => acceptance.accept(view.taskId, {
              task: recovery?.row,
              occurrence: attention.occurrence,
              occurrenceTaskId: attention.entry?.task_id,
              shown: view.resultRun
            })}
            onSent={(what, text, files) => {
              // Asking for changes moves on from a failed Accept: its notice goes with it.
              acceptance.clear(view.taskId)
              setSent({ ...sentReply(text, thread, files), scope: sentScope(view) })
            }}
            onSignIn={onSignIn}
            pills={pills}
            view={view}
          />
        </div>
      )}
    </>
  )
}

// Core chat's anatomy (apps/desktop/src/components/assistant-ui/thread): Hermes replies are
// full-width prose in the assistant-message content slot (its indent, line height and paragraph
// rhythm), your turns are a bordered bubble on the right, and what Hermes did is a quiet
// left-aligned scaffold line in the Hermes column (components/chat/scaffold-row.tsx), starting on
// the same edge as Hermes' messages: an optional glyph, the label, and tabular meta. A finished run
// reads like core's finished turn ("Thought for 12s"), with no glyph. The run going now is one live
// line: core's breathing GlyphSpinner, a shimmering "Working" and its elapsed time in the meta ink. Every body goes through the host's
// MessageTextContent, so markdown matches chat. No words reach it unguarded (task-chat-parity
// ticket 03): a chat row and a record message go through MessageFiles.jsx, and a reply being sent
// is drawn with the host's links, pictures and file cards off. Times show on hover or focus.
// The list can take the keyboard: Hide preview hands it over when the link it would go back to is
// gone (MessageFiles.jsx).
function Thread({ chat = null, files = null, items, live, onToggle, pending, skew }) {
  if (!(chat ? chat.length : items.length) && !live && !pending) return <ActivityLine label="Nothing here yet" />
  return (
    <ol className="rk-thread" tabIndex={-1}>
      {chat && <ChatRows board={row => <ActivityLine at={row.at} glyph={row.glyph} label={row.label} meta={row.meta} />} files={files} onToggle={onToggle} rows={chat} skew={skew} />}
      {!chat && items.map((item, index) =>
        item.type === 'activity' ? (
          <li key={index}>
            <ActivityLine at={item.at} glyph={item.glyph} label={item.label} meta={item.meta} />
          </li>
        ) : (
          <RecordMessage files={files} item={item} key={index} />
        )
      )}
      {pending && (
        <li className="rk-msg rk-msg-you" data-pending="true">
          <div className="rk-msg-label">You · Sending</div>
          {(pending.text || !pending.attachments.length) && (
            <div className="rk-user-bubble">
              <MessageTextContent media={false} previewOnly text={pending.text} />
            </div>
          )}
          <AttachmentChips items={pending.attachments} />
        </li>
      )}
      {live && (
        <li>
          <LiveActivity live={live} />
        </li>
      )}
    </ol>
  )
}

/** One message of the task's own record: a saved result, what you typed, a comment. With the
 *  chat entry that says the same words (`item.said`, an earlier run: lib/chat-files.js
 *  recordFiles) its paths are links and previews like the chat's, read by that entry. Any other
 *  is drawn with the host's links, pictures and file cards off: nothing vouched for its words. */
function RecordMessage({ files, item }) {
  const said = item.said ?? null
  const named = useMessageFiles(said ? { id: said.id, text: said.text, files: said.files, inert: said.inert } : { id: 'record', text: item.text, inert: true }, said ? files : null)
  if (item.type === 'you') {
    return (
      <li className="rk-msg rk-msg-you" ref={named.ref} tabIndex={-1} {...named.on}>
        <TurnLabel at={item.at} who={item.asks === 'changes' ? 'You · Asked for changes' : 'You'} />
        {(item.text || !item.attachments?.length) && (
          <div className="rk-user-bubble">
            <MessageTextContent media={false} previewOnly={named.inert} text={named.text} />
          </div>
        )}
        <AttachmentChips items={item.attachments} />
        {named.preview}
      </li>
    )
  }
  return (
    <li className="rk-msg rk-msg-hermes" data-current={item.current || undefined} data-from={item.type} ref={named.ref} {...named.on}>
      <TurnLabel at={item.at} who={item.type === 'comment' ? 'Comment' : ROUND[item.round] ?? 'Hermes'} />
      <div className="rk-msg-prose" data-slot="aui_assistant-message-content">
        <MessageTextContent previewOnly={named.inert} text={named.text} />
        {named.preview}
      </div>
    </li>
  )
}

/** The run a Run again replaced, read once from its own occurrence and grouped like an earlier
 *  occurrence: its date line, then its thread, behind one hairline. Nothing while it loads.
 *  Its chat is read with it, for the file places its messages hold; like the chat on screen it
 *  gets a second, and a slower one leaves the run's words with their links off. */
function EarlierRun({ api, dest, openFile, previous }) {
  const [run, setRun] = useState(null)
  useEffect(() => {
    let live = true
    let timer = null
    const late = new Promise(resolve => {
      timer = setTimeout(resolve, CONTROLS_WAIT_MS, null)
    })
    const chat = Promise.race([api.get(chatPath(dest, previous.key)).catch(() => null), late])
    Promise.all([api.get(resolverPath(dest, previous.key)), chat])
      .then(([response, said]) => {
        const view = taskView(response)
        if (live && view.kind === 'resolved') setRun({ view, entries: chatOf(said, view.taskId)?.entries ?? null })
      })
      .catch(() => {})
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [api, dest, previous.key])
  const files = useMemo(() => ({ api, dest, occurrence: previous.key, openFile }), [api, dest, previous.key, openFile])
  const items = useMemo(() => (run ? recordFiles(threadOf(run.view), run.entries) : null), [run])
  if (!run) return null
  return (
    <section aria-label={`Earlier run · ${previous.date}`} className="rk-tl-history">
      <ActivityLine glyph="calendar" label={`Earlier run · ${previous.date}`} />
      <Thread files={files} items={items} live={liveActivity(run.view)} />
    </section>
  )
}

/** One settled scaffold line: glyph cell, label, meta (a duration), and the time on hover. */
function ActivityLine({ at, glyph, label, live = false, meta }) {
  return (
    <div className="rk-activity" data-conversation-scaffold="" role={live ? 'status' : undefined}>
      {glyph && (
        <span aria-hidden className="rk-activity-glyph">
          <Codicon name={glyph === 'stop' ? 'debug-stop' : glyph} size="0.75rem" />
        </span>
      )}
      <span className="rk-activity-label">{label}</span>
      {meta && <span className="rk-activity-meta">{meta}</span>}
      {at && (
        <Tip label={FULL.format(new Date(at * 1000))}>
          <time className="rk-activity-meta rk-activity-time" dateTime={new Date(at * 1000).toISOString()}>
            {stamp(at)}
          </time>
        </Tip>
      )}
    </div>
  )
}

/** Says, to a screen reader only, that Hermes added to the thread while it was open. Nothing on
 *  first load or when the task or occurrence on screen changes (scope). ready: true, false, or
 *  null while unknown; an unknown result keeps what was known before it in this scope (false once
 *  a result was ready, so the next one is heard), or stays unknown when the scope opened on it. */
function Arrival({ items, ready, scope }) {
  const seen = useRef({ scope: null, count: 0, ready: null })
  const [said, setSaid] = useState('')
  useEffect(() => {
    const was = seen.current
    seen.current = { scope, count: items.length, ready: ready ?? (was.scope === scope && was.ready != null ? false : null) }
    // Cleared when the thread grows with your own words, so the same line is heard again next time.
    const line = arrivalLine(was, { scope, count: items.length, items, ready })
    if (line != null) setSaid(line)
  }, [scope, items.length, ready])
  return (
    <span className="rk-sr" role="status">
      {said}
    </span>
  )
}

/** The run going now (or waiting): working shimmers with a ticking timer, the rest are quiet. */
function LiveActivity({ live }) {
  const working = live.kind === 'working'
  const elapsed = useElapsed(working, live.since)
  return (
    <div aria-label={live.label} aria-live="polite" className="rk-activity" data-conversation-scaffold="" data-live={live.kind} data-recovery={live.recovery || undefined} role="status">
      <span aria-hidden className="rk-activity-glyph">
        {working ? (
          // Core's running glyph (app/agents/index.tsx statusGlyph), with its exact classes.
          <GlyphSpinner ariaLabel="Working" className="size-3.5 shrink-0 text-[0.95rem] text-muted-foreground/80" spinner="breathe" />
        ) : (
          <Codicon name={live.kind === 'queued' || live.kind === 'waiting' ? 'clock' : live.kind === 'held' ? 'circle-slash' : live.kind === 'paused' ? 'debug-pause' : live.kind === 'notice' ? 'warning' : 'debug-stop'} size="0.75rem" />
        )}
      </span>
      <span className={working ? 'rk-activity-label shimmer' : 'rk-activity-label'}>{live.label}</span>
      {working && (
        <span aria-hidden className="rk-activity-meta">
          {formatElapsed(elapsed)}
        </span>
      )}
      {!working && live.meta && <span className="rk-activity-meta">{live.meta}</span>}
    </div>
  )
}

/** Whole seconds since `since` (epoch seconds), else since mount, ticking once a second while `active`. */
function useElapsed(active, since) {
  const origin = useRef(Number.isFinite(since) ? since * 1000 : Date.now())
  if (Number.isFinite(since) && origin.current !== since * 1000) origin.current = since * 1000
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return undefined
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return Math.max(0, Math.floor((now - origin.current) / 1000))
}

/** A small flat control above the composer when new messages arrived below what you're reading. */
function JumpToLatest({ onJump }) {
  return (
    <div className="rk-tl-jump">
      <Button onClick={onJump} size="xs" variant="ghost">
        <Codicon name="arrow-down" size="0.75rem" />
        Jump to latest
      </Button>
    </div>
  )
}


/** "You · 3:27 PM" above a turn ("Yesterday, 3:27 PM", "Sep 28, 3:27 PM"), full date in a tip. */
function TurnLabel({ at, who }) {
  return (
    <div className="rk-msg-label">
      {who}
      {at && (
        <>
          {' · '}
          <Tip label={FULL.format(new Date(at * 1000))}>
            <time className="rk-msg-time" dateTime={new Date(at * 1000).toISOString()}>
              {stamp(at)}
            </time>
          </Tip>
        </>
      )}
    </div>
  )
}

const PROBLEM_ICONS = {
  sign_in: 'lock',
  wrong_owner: 'remote',
  wrong_profile: 'account',
  not_found: 'search',
  unavailable: 'debug-disconnect',
  backend_missing: 'extensions'
}

export function LinkProblem({ kind, onRetry, onSignIn, profile }) {
  const copy = LINK_PROBLEMS[kind] ?? LINK_PROBLEMS.unavailable
  const signIn = kind === 'sign_in' && onSignIn
  return (
    <div className="rk-tl-problem" data-kind={kind} role="alert">
      <Codicon className="rk-tl-problem-icon" name={PROBLEM_ICONS[kind] ?? 'warning'} size="1.1rem" />
      <h2>{copy.title}</h2>
      <p>{copy.body.replace('{profile}', profile ?? 'right')}</p>
      {copy.action && (
        <div className="rk-tl-problem-actions">
          {signIn ? (
            <>
              <Button onClick={onRetry} size="sm" variant="ghost">
                Try again
              </Button>
              <Button onClick={onSignIn} size="sm">
                Sign in
              </Button>
            </>
          ) : (
            <Button onClick={onRetry} size="sm" variant="secondary">
              {copy.action === 'Sign in' ? 'Try again' : copy.action}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

/** The browser page opened without a task: how to open one, with no error styling. */
export function LinkEmpty() {
  return (
    <div className="rk-tl-problem" data-kind="no_task">
      <Codicon className="rk-tl-problem-icon" name="link" size="1.1rem" />
      <h2>{NO_TASK.title}</h2>
      <p>{NO_TASK.body}</p>
    </div>
  )
}

function OccurrencePicker({ labels, onChoose, repeating, view }) {
  const ordered = [...view.occurrences].reverse()
  const texts = pickerTexts(labels, ordered, repeating)
  return (
    <label className="rk-tl-occurrence">
      <span className="rk-tl-visually-hidden">{repeating ? 'Occurrence' : 'Run'}</span>
      <select onChange={event => onChoose(event.target.value)} value={view.selectedOccurrence ?? ''}>
        {ordered.map((entry, index) => (
          <option key={entry.id} value={entry.id}>
            {texts[index]}
          </option>
        ))}
      </select>
      <Codicon name="chevron-down" size="0.7rem" />
    </label>
  )
}

// What a send whose file bytes this window no longer has gets: nothing is posted.
const FILE_GONE = 'A file in the box is gone. Remove it and add it again.'
// A file that could not join the box: unreadable, or its bytes could not be kept.
const notAdded = name => `${attachmentName(name)} couldn't be added.`
// What a kept reply gets when its file's bytes are gone and the box holds another draft since.
const REPLY_GONE = "That reply's file is gone. Your draft is kept."
// What a send that waited on a read gets when the question or result it was for moved on.
const CHANGED = 'The task changed. Your draft is kept.'
// A saved draft without the receipt it kept: its words and files alone.
const draftOf = saved => (saved?.text || saved?.files?.length ? { text: saved.text ?? '', ...(saved.files?.length ? { files: saved.files } : {}) } : null)
// The submission a saved draft keeps for retry, as it went.
const receiptOf = saved => {
  if (!saved?.key) return null
  const sentFiles = restoredFiles(saved.sentFiles)
  return { key: saved.key, token: saved.token, text: saved.sent ?? saved.text, ...(sentFiles.length ? { files: sentFiles } : {}), ...(saved.choice ? { choice: true } : {}), seen: saved.seen ?? 0 }
}
// Whether a draft is exactly what a send carried: its words, and its files by id in the same order
// (a file of the same name put in since is another file).
const idsOf = files => (files ?? []).map(item => item.id).join('\n')
const sameDraft = (draft, sent) => String(draft?.text ?? '').trim() === sent.text && idsOf(draft?.files) === idsOf(sent.files)
// The task and occurrence a reply answered (TaskConversation's sent).
const sentScope = view => (view ? `${view.taskId}:${view.selectedOccurrence ?? ''}` : null)

/** Chat composer. Enter sends, Shift+Enter adds a line. A result adds Accept above it.
 *  carryFrom: the draft key of this task's "Message Hermes" box.
 *  Files and pictures join a reply or a change request as in Message Hermes (ticket 07's "+"
 *  menu, drop and paste): their descriptors are kept with the draft, their bytes in this window
 *  (lib/attachment-bytes.js) under the draft's key. A submission keeps its own, so Retry posts the
 *  same bytes under the same key. Bytes go once no draft or kept submission here names them; the
 *  box never sweeps others' at open, since another window may still be sending them. */
function Composer({ api, attention, autoFocus, carryFrom = null, dest, mode, onRefresh, onSent, onSignIn, openFile, pills = null, view, accepting, catchingUp = false, onAccept, onRetried, refused = false, retry = null }) {
  const storageKey = draftKey(dest, view.selectedOccurrence, mode)
  // Text typed in "Message Hermes" and not sent when the task turned into this question or result:
  // with no draft text of its own (a kept retry alone is not one), the box starts with it (the
  // choices still show first).
  const [carried] = useState(() => {
    const own = store.read(storageKey)
    if (!carryFrom || own?.text || own?.files?.length) return null
    const said = store.read(carryFrom)
    return said?.taskId === view.taskId && (said.text?.trim() || said.files?.length) ? { text: said.text ?? '', files: restoredFiles(said.files) } : null
  })
  // held: a reply kept for retry is still open, so the carried text waits. Until that reply is
  // settled or dropped, Send means the kept reply, and the box must not show other text for it.
  const [held, setHeld] = useState(() => carried !== null && Boolean(store.read(storageKey)?.key))
  const [text, setText] = useState(() => (carried !== null && !held ? carried.text : store.read(storageKey)?.text ?? ''))
  // The files and pictures going with the next send, in the order added (lib/attachments.js), and
  // the bytes this box holds for them and for a kept submission, by id. reading: adds whose files
  // are still being read; a send waits for them, so it never goes without what was just added.
  const [files, setFiles] = useState(() => carried && !held ? carried.files : restoredFiles(store.read(storageKey)?.files))
  const [blobs, setBlobs] = useState(() => new Map())
  const [reading, setReading] = useState(0)
  // lent: the carried text is still the message box's draft, shown here but not this box's yet.
  // It moves here once the person edits it or sends it from this box: only then does the message
  // box give it up (keeping its unsent messages, for Retry). Answered another way (a quick reply),
  // it is still in Message Hermes when the task works again.
  const [lent, setLent] = useState(carried !== null && !held)
  const take = () => {
    if (!lent) return
    setLent(false)
    const said = store.read(carryFrom)
    // The message box gives up the draft alone: its unsent messages, an open edit and the
    // drafts an edit pushed aside stay its own.
    if (said?.taskId === view.taskId && said.text === text && idsOf(said.files) === idsOf(files)) store.write(carryFrom, said.rows?.length || said.edit || said.parked?.length ? { ...said, text: '', files: undefined } : null)
  }
  // { key, token, text, files? }: a submission whose answer never arrived. Until it resolves, Send
  // replays exactly that key, text and files (the backend rejects one key with other content), so
  // the box locks.
  const [submission, setSubmission] = useState(() => receiptOf(store.read(storageKey)))
  const [sending, setSending] = useState(null)
  const [notice, setNotice] = useState(null)
  const field = useRef(null)
  const ready = attention.available && attention.token
  // A repeating reminder's occurrence may be held back (occurrenceHolds) until GET /occurrences
  // answers, so its Accept waits for that read instead of showing and then vanishing.
  const canAccept = mode === 'review' && view.actions.includes('accept') && !(dest.occurrence && attention.loading)
  const replaying = Boolean(submission?.key && submission.token === attention.token)
  const reply = mode === 'reply'
  const boxMode = composerMode({ input: mode })
  const table = COMPOSER_MODES[boxMode]
  const copy = useComposerCopy()
  const shown = replaying ? submission.text : text
  const shownFiles = replaying ? (submission.files ?? []) : files
  const empty = !shown.trim() && !shownFiles.length
  // Quick replies (#171): a question's choices show as a picker in place of the box until
  // "Type your own". picked: the choice last picked for this question; answered: the question a
  // send went through for.
  const [typingFor, setTypingFor] = useState(null)
  const typing = Boolean(typingFor) && typingFor === attention.token
  const [picked, setPicked] = useState(null)
  const [answered, setAnswered] = useState(null)
  const picker = quickPicker({
    choices: reply ? offeredChoices(attention.entry) : null,
    typing,
    draft: lent ? '' : text,
    attached: files.length > 0,
    replay: replaying ? submission.text : null,
    picked: picked?.token === attention.token ? picked.text : null,
    sending: Boolean(sending),
    sent: Boolean(answered) && answered === attention.token,
    failed: Boolean(notice),
    ready: Boolean(ready)
  })
  const boxShown = !picker || picker.own.open

  // A reply whose answer was lost, then settled by Hermes: don't offer it again for the next
  // question. Never while a send is out: its answer settles it instead. A kept reply this box took
  // from the saved draft (adopted) waits until this box has read its question: a token read before
  // that says nothing of Hermes moving past it.
  const adopted = useRef(null)
  useEffect(() => {
    const taken = adopted.current?.key && adopted.current.key === submission?.key ? adopted.current : null
    if (taken && attention.token === submission.token) taken.seen = true
    const settled = !sending && (!taken || taken.seen) && settledSubmission(submission, attention.token, text, threadOf(view), files)
    if (!settled) return
    // A quick reply never took the box's own words and files.
    settle(submission.key, saved => settled.clear && !submission.choice && sameDraft(saved, submission))
  }, [submission, attention.token, text, view, files, sending]) // eslint-disable-line react-hooks/exhaustive-deps

  // The kept reply is gone and nothing was typed meanwhile: the carried text shows now.
  useEffect(() => {
    if (!held || submission) return
    setHeld(false)
    if (text || files.length) return
    setText(carried.text)
    setFiles(carried.files)
    setLent(true)
  }, [held, submission, text, carried, files])

  // Desktop puts the caret in the reply box when the task opens, as core chat does for its composer.
  useEffect(() => {
    if (autoFocus || typing) field.current?.focus({ preventScroll: true })
  }, [autoFocus, typing])

  const kept = (own, sub, borrowed = lent) => {
    const draft = borrowed ? [] : restoredFiles(files)
    const saved = sub ? { key: sub.key, token: sub.token, sent: sub.text, ...(sub.files?.length ? { sentFiles: sub.files } : {}), ...(sub.choice ? { choice: true } : {}), seen: sub.seen ?? 0 } : {}
    return own || sub || draft.length ? { text: own, ...(draft.length ? { files: draft } : {}), ...saved } : null
  }
  useEffect(() => {
    store.write(storageKey, kept(lent ? '' : text, submission))
    for (const item of files) unsaved.current.delete(item.id)
  }, [storageKey, text, submission, lent, files]) // eslint-disable-line react-hooks/exhaustive-deps
  // Whatever settles a send (its answer, or Hermes moving on) goes by the saved draft, which every
  // box for this task shares: the send's receipt goes, and its words and files too when `clear`
  // finds them exactly what went. A draft or receipt saved since (another box, a later send) is not
  // its to clear. The box then holds what is saved, so its next save and byte cleanup keep that.
  // Returns what is left.
  const settle = (key, clear) => {
    const saved = store.read(storageKey)
    const left = saved?.key === key ? (clear(saved) ? null : draftOf(saved)) : saved
    if (saved?.key === key) store.write(storageKey, left)
    adopted.current = left?.key ? { key: left.key, previousToken: attention.token, seen: false } : null
    setSubmission(receiptOf(left))
    // The same files keep what the box knows of them (bytes gone); others come as saved.
    if (!latest.current.lent || left?.text || left?.files?.length) setFiles(current => (idsOf(current) === idsOf(left?.files) ? current : restoredFiles(left?.files)))
    // Words lent from Message Hermes stay until the saved draft has words of its own.
    if (left?.text || left?.files?.length || !latest.current.lent) {
      setLent(false)
      setText(left?.text ?? '')
    }
    return left
  }

  // The bytes of the files kept with the draft and the kept submission come back as the box
  // opens; one whose bytes are gone shows so, and the box will not send it.
  useEffect(() => {
    const ids = [...heldIds(files, submission ? [submission] : [])]
    if (!ids.length) return
    let live = true
    void Promise.all(ids.map(id => bytes().get(id).catch(() => null))).then(found => {
      if (!live) return
      setBlobs(current => new Map([...current, ...ids.flatMap((id, at) => (found[at] ? [[id, found[at]]] : []))]))
      const gone = new Set(ids.filter((_, at) => !found[at]))
      if (gone.size) setFiles(current => current.map(item => (gone.has(item.id) ? { ...item, missing: true } : item)))
    })
    return () => {
      live = false
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const heldAttachments = useMemo(() => heldIds(files, submission ? [submission] : []), [files, submission])
  useAttachmentHold(heldAttachments, blobs, setBlobs)

  // Files from the "+" menu, a drop or a paste join the box in the order given, one add at a time
  // so the limits count each (lib/attachments.js admit). What one leaves out is said above the box.
  // Each is stored before it shows, so a send that names it can always find its bytes.
  // text: the box's own words (none while lent), with files the draft a settling send compares.
  const latest = useRef(null)
  latest.current = { files, blobs, text: lent ? '' : text, lent }
  const adding = useRef(Promise.resolve())
  // open: the box is on screen. An add or paste that lands after it closed keeps nothing: what it
  // had already stored goes, and only that, since no draft names it. unsaved: bytes an add stored
  // that no saved draft names yet; the box closing first drops them, and only them.
  const open = useRef(true)
  const unsaved = useRef(new Set())
  useEffect(() => {
    open.current = true
    return () => {
      open.current = false
      if (unsaved.current.size) void bytes().drop([...unsaved.current])
    }
  }, [])
  // Reads in flight, from the moment a paste or add starts: a send waits for every one.
  const reads = useRef(0)
  const readFor = change => {
    reads.current += change
    setReading(reads.current)
  }
  // A file that did not join the box calls off a send waiting for it, so the words never go
  // without it. The draft and the files that did join stay; sending again is the person's call.
  const refuse = text => {
    if (!open.current) return
    setQueued(null)
    setNotice({ tone: 'danger', text })
  }
  const addFiles = incoming => {
    take()
    readFor(1)
    adding.current = adding.current
      .then(async () => {
        if (!open.current) return
        const sniffed = await Promise.all(
          incoming.map(async file => {
            try {
              return { file, picture: pictureOf(new Uint8Array(await file.slice(0, 16).arrayBuffer())) }
            } catch {
              return { file, unreadable: true }
            }
          })
        )
        if (!open.current) return
        const readable = sniffed.filter(entry => !entry.unreadable)
        const { take: taken, refusal } = admit(latest.current.files, readable.map(entry => entry.file))
        const added = taken.map(at => {
          const { file, picture } = readable[at]
          return { item: { id: newKey(), kind: picture ? 'image' : 'file', name: attachmentName(file.name, picture), size: file.size, type: picture?.type ?? file.type ?? '' }, file }
        })
        const wrote = await Promise.allSettled(added.map(({ item, file }) => bytes().put(item.id, file)))
        const stored = added.filter((_, at) => wrote[at].status === 'fulfilled')
        if (!open.current) {
          if (stored.length) void bytes().drop(stored.map(({ item }) => item.id))
          return
        }
        stored.forEach(({ item }) => unsaved.current.add(item.id))
        const fresh = new Map(latest.current.blobs)
        stored.forEach(({ item, file }) => fresh.set(item.id, file))
        latest.current = { ...latest.current, files: [...latest.current.files, ...stored.map(({ item }) => item)], blobs: fresh }
        setBlobs(fresh)
        setFiles(latest.current.files)
        const lost = sniffed.find(entry => entry.unreadable)?.file ?? added.find((_, at) => wrote[at].status === 'rejected')?.file
        if (refusal || lost) refuse(refusal ?? notAdded(lost.name))
        field.current?.focus({ preventScroll: true })
      })
      .catch(() => refuse(notAdded(incoming[0]?.name)))
      .finally(() => readFor(-1))
  }
  const removeFile = item => {
    take()
    setFiles(current => current.filter(entry => entry.id !== item.id))
    setNotice(current => (current?.text === FILE_GONE ? null : current))
    field.current?.focus({ preventScroll: true })
  }
  // The bytes a send carries, as the route takes them ({ kind, name, data }), in the order added;
  // { gone } names the ones this window no longer has.
  const bodiesOf = async going => {
    const out = []
    const gone = new Set()
    for (const item of going) {
      const blob = latest.current.blobs.get(item.id) ?? (await bytes().get(item.id).catch(() => null))
      const data = blob ? await dataUrl(blob).catch(() => null) : null
      if (data) out.push({ kind: item.kind, name: item.name, data })
      else gone.add(item.id)
    }
    return gone.size ? { gone } : { attachments: out }
  }

  // choice: a quick reply. It answers without the box, so the box's text stays where it is; so
  // does a replay, which sends the kept reply again and not what the box holds.
  const send = async (what, choice = null) => {
    if (sending || accepting) return
    if (what === 'accept') return catchingUp ? undefined : onAccept()
    // An older question can remain visible while the next one loads. Sending it again would
    // overwrite the retry key that another popup saved for the next question.
    const taken = adopted.current
    if (taken && taken.key === submission?.key && !taken.seen && attention.token === taken.previousToken && attention.token !== submission.token) {
      return setNotice({ tone: 'danger', text: CHANGED })
    }
    setNotice(null)
    // A quick reply answers with its words alone: the box's files wait in the box.
    const going = choice === null && !replaying ? files : []
    // A quick reply answers without the box, so its draft stays. Sent again, a reply is what it
    // was when first sent, whichever row or key sends it.
    const aside = replaying ? Boolean(submission.choice) : choice !== null
    if (going.some(item => item.missing)) return setNotice({ tone: 'danger', text: FILE_GONE })
    setSending(what)
    const said = choice ?? text
    const boxed = choice === null && !replaying
    if (boxed) take()
    // Persist the key, exact text and files before the request, so a lost response retries the same submission.
    const made = nextSubmission(submission, attention.token, said, newKey, going)
    const carried = made.files?.length ? await bodiesOf(made.files) : { attachments: null }
    if (carried.gone) {
      // A file's bytes are gone from this window, so nothing is posted. A kept submission can't
      // be sent again without them, so its receipt goes, and only that: the draft stays as it is
      // now (if unchanged since, the same words and files, the gone ones marked) for a new send.
      // If the first one did reach Hermes, that send is refused as already answered, so nothing
      // goes twice.
      const left = made === submission ? settle(made.key, () => false) : { files }
      setFiles(current => current.map(item => (carried.gone.has(item.id) ? { ...item, missing: true } : item)))
      setSending(null)
      return setNotice({ tone: 'danger', text: (left?.files ?? []).some(item => carried.gone.has(item.id)) ? FILE_GONE : REPLY_GONE })
    }
    // How many of your messages already say this, so a later copy in the thread is known to be this one.
    const payload = { ...made, ...(aside ? { choice: true } : {}), seen: made.seen ?? sentReply(made.text, threadOf(view), made.files).seen }
    setSubmission(payload)
    store.write(storageKey, kept(lent && !boxed ? '' : text, payload, lent && !boxed))
    try {
      const response = await api.post('/attention/submissions', {
        key: payload.key,
        task_id: view.taskId,
        token: payload.token,
        action: what,
        text: payload.text,
        ...(carried.attachments ? { attachments: carried.attachments } : {})
      })
      const outcome = submissionOutcome(response, what, view.taskId)
      // Its receipt goes once no retry may reuse its key; the draft too once it went, if the box
      // and the saved draft both still hold exactly what it carried (edits since stay).
      if (!outcome.sameKey) settle(payload.key, saved => !outcome.keepDraft && !aside && [saved, latest.current].every(draft => sameDraft(draft, payload)))
      if (outcome.kind === 'sent') onSent(what, payload?.text ?? '', payload.files ?? [])
      if (outcome.kind === 'sent' || outcome.kind === 'already') setAnswered(payload.token)
      // The board's Needs you indicators read the same subscription; let it catch up now.
      if (outcome.reread) {
        window.dispatchEvent(new CustomEvent('rk:attention-refresh'))
        window.dispatchEvent(new CustomEvent('rk:task-changed'))
      }
      setNotice(outcome.kind === 'sent' ? null : { text: outcome.message, tone: outcome.kind === 'pending' ? undefined : 'danger' })
      if (outcome.reread) void onRefresh()
    } catch (error) {
      const kind = classifyLinkError(error)
      if (kind === 'superseded') return
      setNotice({
        tone: 'danger',
        text:
          kind === 'sign_in'
            ? 'You were signed out. Your reply is saved here.'
            : "Couldn't reach Hermes. Your draft is kept; send again to retry.",
        signIn: kind === 'sign_in'
      })
    } finally {
      setSending(null)
    }
  }

  // What this box can do, by the names its two modes carry in the table (lib/composer-mode.js):
  // a question's box replies, a result's asks for changes. Enter, the chord and the round button
  // all go through `submit`, which does whatever the mode on screen names.
  const actions = { reply: (choice = null) => void send('reply', choice), changes: () => void send('request_changes') }
  const submit = () => {
    if (!ready || sending || accepting) return
    // Files still being read go with this send: it waits for them.
    if (reads.current) return hold()
    if (!empty) actions[table.enter]()
  }
  const pick = index => {
    if (!ready || sending || accepting) return
    const choice = picker.rows[index].text
    setPicked({ token: attention.token, text: choice })
    actions.reply(choice)
  }
  // Enter pressed while the reply controls are still loading (opened straight from a
  // notification), or while files are read, sends once they're ready, instead of being dropped.
  // queued: the question or result it was pressed for, by token (none yet while the controls
  // first load: it takes the first) and task. One that changed meanwhile calls it off and keeps
  // the draft; editing cancels it too. The box opens anew for another occurrence or mode.
  const [queued, setQueued] = useState(null)
  const hold = () => setQueued({ token: attention.token, taskId: view.taskId })
  useEffect(() => {
    if (!queued) return
    if ((queued.token && queued.token !== attention.token) || queued.taskId !== view.taskId) {
      setQueued(null)
      return setNotice({ tone: 'danger', text: CHANGED })
    }
    if (!ready || sending || accepting || reads.current) return
    setQueued(null)
    submit()
  }, [queued, ready, reading, attention.token, view.taskId]) // eslint-disable-line react-hooks/exhaustive-deps
  const enter = () => {
    if (!ready && attention.loading && (!empty || reading)) hold()
    else submit()
  }
  // The same key decision as Message Hermes (lib/composer-keys.js): Enter and Cmd/Ctrl+Enter
  // send, Shift+Enter and a touch keyboard's Return add a line, an IME's Enter is its own.
  const onKeyDown = event => void pressKey(event, { mode: boxMode, text: shown, coarse: coarsePointer(), attached: shownFiles.length > 0 || reading > 0 }, { reply: enter, changes: enter })
  const signInFirst = Boolean(notice?.signIn && onSignIn)
  // Files join the box while it is open for typing: not while a send is out or a kept one waits.
  const attachable = boxShown && !replaying && !sending && !accepting
  // A pasted picture joins the box, as in the regular chat; words pasted with it go in as typed.
  const onPaste = event => {
    if (!attachable) return
    const pictures = [...(event.clipboardData?.items ?? [])].filter(item => item.kind === 'file' && item.type.startsWith('image/')).map(item => item.getAsFile()).filter(Boolean)
    if (!pictures.length) return
    addFiles(pictures)
    if (!event.clipboardData.getData('text').trim()) event.preventDefault()
  }
  // Paste image, from the "+" menu: the first picture on the clipboard, where the page may read it.
  const canReadClipboard = useClipboardRead()
  const pasteImage = async () => {
    readFor(1)
    try {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find(kind => kind.startsWith('image/'))
        if (!type) continue
        const picture = await item.getType(type)
        if (open.current) addFiles([new File([picture], '', { type })])
        return
      }
      refuse(copy.noClipboardImage)
    } catch {
      refuse(copy.clipboardPasteFailed)
    } finally {
      readFor(-1)
    }
  }
  const drop = useFileDrop(addFiles, attachable)

  return (
    <section aria-label={reply ? 'Reply' : 'Review'} className="rk-composer-wrap rk-reply" {...drop.handlers}>
      {/* A result has one button, Accept. Asking for changes is the box below it: typing there and
          sending is the request, so it needs no button of its own. */}
      {canAccept && <ResultFiles api={api} attention={attention.entry?.attention} key={`${view.taskId}:${attention.entry?.attention?.run_id}`} openFile={openFile} resultRun={view.resultRun} taskId={view.taskId} />}
      {canAccept && !refused && (
        <div className="rk-review-actions">
          <Button className="rk-accept" disabled={Boolean(sending || accepting || catchingUp)} onClick={() => void send('accept')} size="sm">
            {accepting ? 'Accepted' : 'Accept'}
          </Button>
        </div>
      )}
      {/* Accept can never take this result: Retry asks Hermes for one that can be accepted. */}
      {canAccept && refused && retry && (
        <div className="rk-review-actions">
          <RecoveryActions api={api} onDone={() => { onRetried?.(); onRefresh() }} rec={retry} state={view.state} />
        </div>
      )}
      {notice && (
        <p className="rk-composer-note" data-tone={notice.tone} role={notice.tone === 'danger' ? 'alert' : 'status'}>
          {notice.tone === 'danger' && <Codicon name="warning" size="0.75rem" />}
          {notice.text}
        </p>
      )}
      {!notice && replaying && !sending && (
        <p className="rk-composer-note">This reply may not have gone through. Send it again; it won't be sent twice.</p>
      )}
      {!notice && !ready && !attention.loading && (
        <p className="rk-composer-note">
          {attention.available
            ? 'Hermes is still saving this. You can reply in a moment.'
            : attention.failed
              ? "Couldn't load the reply controls. Trying again shortly."
              : "Replies aren't set up on this Hermes yet."}
        </p>
      )}
      {picker && <QuickReplies onOwn={() => setTypingFor(attention.token)} onPick={pick} picker={picker} sending={Boolean(sending)} />}
      {signInFirst && !boxShown && (
        <div className="rk-review-actions">
          <Button onClick={onSignIn} size="sm">
            Sign in to send
          </Button>
        </div>
      )}
      <ComposerField
        // A kept submission's files are fixed: they show as what it carries, with no Remove.
        above={replaying ? <AttachmentChips items={shownFiles} /> : <AttachmentPills blobs={blobs} copy={copy} files={files} onRemove={removeFile} />}
        busy={Boolean(sending)}
        disabled={Boolean(accepting)}
        field={field}
        hidden={!boxShown}
        label={table.label}
        leading={<AttachButton copy={copy} disabled={!attachable} onFiles={addFiles} onPasteImage={canReadClipboard ? pasteImage : null} />}
        onChange={event => {
          setQueued(null)
          take()
          setText(event.target.value)
        }}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        placeholder={table.placeholder}
        // Read-only, not disabled, while it sends: the caret stays put for a retry.
        readOnly={replaying || Boolean(sending)}
        value={shown}
      >
        {!signInFirst && pills}
        {signInFirst ? (
          <Button onClick={onSignIn} size="sm">
            Sign in to send
          </Button>
        ) : (
          <RoundButton
            disabled={empty || !ready || Boolean(sending || accepting)}
            keys={['↵']}
            label={reply ? 'Send reply' : 'Send changes'}
            onClick={submit}
            spinning={Boolean(sending || queued)}
            tip={copy[table.send]}
          />
        )}
      </ComposerField>
      <DropSheet copy={copy} over={drop.over} />
    </section>
  )
}
