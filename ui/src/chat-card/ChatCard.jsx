// The live card above the composer of a task's Hermes chat (#175): the reminder, its state as the
// board shows it, its list, and a way back to the board. It has no actions of its own; answering
// is typing in the chat (ADR 004). Contract: reminders_kanban/api/chat-card-contract.md.
import { Button, atom, host, useQuery, useValue } from '@hermes/plugin-sdk'
import { useEffect } from 'react'

import { getSetup, isRouted, queryKey, request, useScope } from '../api/client.js'
import { getOccurrences } from '../api/occurrences.js'
import { chatCard } from '../lib/chat-card.js'
import { openTask, useAttentionFeed } from '../questions/feed.js'
import { defineStyles } from '../styles.js'
import { ListDot } from '../theme/ListDot.jsx'
import css from './chat-card.css'

defineStyles(css)

// The composer-top area passes no props. The focused chat is the one the user is in: the primary
// chat, or the session tile they last clicked into.
const focusedChat = host.state.focusedStoredSessionId ?? atom(null)

export function ChatCard() {
  const scope = useScope()
  const session = useValue(focusedChat)
  const feed = useAttentionFeed()
  const match = useQuery({
    queryKey: queryKey(scope, 'chat-task', session),
    queryFn: () => request(scope, `/chat-task?session=${encodeURIComponent(session)}`),
    enabled: () => Boolean(session) && isRouted(scope),
    retry: false,
    staleTime: Infinity
  })
  const bound = Boolean(match.data?.task_id)
  // A queued task's place ("Up next") moves with admission, and a chat can become a task's after
  // it was first read, so the open chat rereads its match with every feed read, as the board
  // rereads its queue.
  const routed = isRouted(scope)
  const { refetch } = match
  useEffect(() => {
    if (session && routed) void refetch({ cancelRefetch: false })
  }, [session, routed, feed, refetch])
  // The same saved-setup read the board starts from: list names and colors, no Reminders read.
  const setup = useQuery({
    queryKey: queryKey(scope, 'setup'),
    queryFn: () => getSetup(scope),
    enabled: () => bound && isRouted(scope),
    retry: false,
    staleTime: Infinity
  })
  // The board's own occurrences read: a repeating reminder's occurrence names its reminder only there.
  const occurrences = useQuery({
    queryKey: queryKey(scope, 'occurrences'),
    queryFn: () => getOccurrences(scope),
    enabled: () => bound && isRouted(scope),
    retry: false,
    staleTime: Infinity
  })

  // Both reread with each feed read (and with each task's chat), so a task newer than a cached
  // occurrences read, or a reminder renamed since (on any board window), reads as its card does.
  const taskId = match.data?.task_id ?? null
  const { refetch: rereadSetup } = setup
  const { refetch: rereadOccurrences } = occurrences
  useEffect(() => {
    if (!taskId || !routed) return
    void rereadSetup({ cancelRefetch: false })
    void rereadOccurrences({ cancelRefetch: false })
  }, [taskId, routed, feed, rereadSetup, rereadOccurrences])

  const card = chatCard(match.data, feed, setup.data, occurrences.data)
  if (!card) return null
  const { agent, list, title } = card
  return (
    <div className="rk-chat-card" data-tone={agent.tone}>
      <span aria-hidden className="rk-agent-dot" data-tone={agent.tone} />
      <span className="rk-chat-card-title" dir="auto" title={title}>
        {title}
      </span>
      <span aria-live="polite" className="rk-chat-card-state" data-tone={agent.tone}>
        {agent.label}
      </span>
      {list && (
        <span className="rk-chat-card-list">
          <ListDot token={list.dot} />
          {list.name}
        </span>
      )}
      <Button
        className="rk-chat-card-open"
        onClick={() => openTask(card.taskId, card.occurrenceId)}
        size="xs"
        type="button"
        variant="ghost"
      >
        Open on board
      </Button>
    </div>
  )
}
