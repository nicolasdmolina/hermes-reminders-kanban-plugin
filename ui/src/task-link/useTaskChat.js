import { useCallback, useEffect, useRef, useState } from 'react'

import { mark } from '../lib/chat-queue.js'
import { chatOf, chatPath, classifyLinkError } from '../lib/task-link.js'

// While Hermes runs a turn the preview follows it closely; otherwise it rereads with the task.
const LIVE_MS = 2_000
const IDLE_MS = 15_000

/**
 * The task's Hermes chat (GET /task-links/<owner>/<link>/chat): { phase, chat }.
 * phase: 'loading' until the first answer, then 'ready', or 'failed' when no answer came yet and a
 * read failed or Hermes couldn't read the chat (`unavailable_owner`): the panel waits out its second
 * as for a slow read, then its record stands in (#230). chat: null for a task with no chat (the
 * old thread view stays) or { entries, running, queued, skew }. A failed read keeps a chat that was
 * on screen; `missing` is true when the task's chat was deleted. An answer lands however long it
 * takes, unless the panel has moved to another task or occurrence, or a newer answer already
 * landed. An answer for a task other than `taskId` (the one the panel shows) is dropped too: a
 * repeating reminder's next occurrence never shows its chat under the previous occurrence's
 * controls. No poll starts while a read is still out, so a slow backend gets one read at a time.
 * `version` changes whenever the task's own read does, so the chat rereads with it. `version` in
 * the state is the task read the chat on screen was asked after, so the panel can tell a chat that
 * has not caught up with the task (a newer result the board has and the chat does not show yet).
 * `asked` is the mark (lib/chat-queue.js) taken when the chat on screen was asked for, so the popup
 * knows which of its sends that read already shows.
 */
export function useTaskChat(dest, api, occurrence, version, active, taskId = null) {
  const [state, setState] = useState({ phase: 'loading', chat: null, key: null, version: null })
  const asked = useRef(version)
  asked.current = version
  const key = `${dest.owner}:${dest.link}:${dest.profile}:${occurrence ?? ''}:${taskId ?? ''}`
  // This conversation's reads, numbered as sent: `applied` is the newest that landed, `out` how many are pending.
  const reads = useRef({ key: null, sent: 0, applied: 0, out: 0 })
  const read = useCallback(async () => {
    if (reads.current.key !== key) reads.current = { key, sent: 0, applied: 0, out: 0 }
    const mine = reads.current
    const order = ++mine.sent
    const lands = () => reads.current === mine && order > mine.applied
    const after = asked.current
    const askedMark = mark()
    // Keep the preview on screen; with nothing yet, the read failed, not "no chat".
    const failed = () => setState(current => (current.key === key && current.phase === 'ready' ? current : { phase: 'failed', chat: null, key, version: after }))
    mine.out += 1
    try {
      const response = await api.get(chatPath(dest, occurrence))
      if (!lands()) return
      // Hermes couldn't read the chat this time (the next read shows it): a failed read, not "no chat".
      if (response?.status === 'unavailable_owner') return failed()
      const chat = chatOf(response, taskId)
      // Another task's answer is dropped and never outdates a slower one for this task.
      if (chat === undefined && response?.status === 'resolved') return
      mine.applied = order
      // No answer: keep what is on screen, still loading if nothing is.
      // missing: the task had a chat and it was deleted (Open in Hermes then says so).
      setState(current => (chat !== undefined ? { phase: 'ready', chat, key, version: after, asked: askedMark, missing: chat === null && Boolean(response.missing) } : current.key !== key ? { phase: 'ready', chat: null, key, version: after, asked: askedMark } : current))
    } catch (error) {
      if (!lands() || classifyLinkError(error) === 'superseded') return
      failed()
    } finally {
      mine.out -= 1
    }
  }, [api, dest, occurrence, key, taskId])

  useEffect(() => {
    void read()
  }, [read, version])

  const running = Boolean(state.key === key && state.chat?.running) || Boolean(active)
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible' && !(reads.current.key === key && reads.current.out)) void read()
    }, running ? LIVE_MS : IDLE_MS)
    return () => clearInterval(timer)
  }, [read, running, key])

  useEffect(() => () => void (reads.current = { key: null, sent: 0, applied: 0, out: 0 }), [])
  return state.key === key ? state : { phase: 'loading', chat: null, key, version: null }
}
