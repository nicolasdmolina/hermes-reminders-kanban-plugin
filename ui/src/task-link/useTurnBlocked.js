import { useCallback, useEffect, useRef, useState } from 'react'

import { blockedPath } from '../lib/task-link.js'

// Each read calls Hermes' gateway, so it is asked only while something could go into a running turn.
const BLOCKED_MS = 4_000

/**
 * Whether `turn`, the turn the chat read shows running, waits on the person (an approval, a
 * question or a viewer request Hermes holds it for): Desktop's composer then queues typed words
 * instead of steering or redirecting them (busy-submit-state.ts blockingPrompt). Asked when
 * `turn` is given (null: nothing could go into a turn now, and nothing is asked), then every few
 * seconds while it stays, and at once whenever `asks` changes (words typed that could go in). An
 * answer about another turn says nothing. The server checks again at the press, so a turn that
 * starts waiting between reads still keeps the words out.
 *
 * Returns [blocked, heldOn]: `heldOn(turn)` takes a press Hermes refused because that turn waits
 * as the answer, until the next read. A read asked before that refusal says nothing about the
 * turn after it (an approval can open between the two), so its answer is dropped.
 */
export function useTurnBlocked(api, dest, occurrence, turn, asks = null) {
  const [answer, setAnswer] = useState(null)
  // Counts the reads asked and the refusals taken: an answer counts only when nothing newer
  // (a read asked later, or a refusal) has spoken since it was asked.
  const order = useRef({ asked: 0, spoken: 0 })
  useEffect(() => {
    if (!turn) return undefined
    let live = true
    let out = false
    const ask = async () => {
      if (out || document.visibilityState !== 'visible') return
      out = true
      const mine = ++order.current.asked
      try {
        const response = await api.get(blockedPath(dest, occurrence))
        if (!live || response?.status !== 'resolved' || mine <= order.current.spoken) return
        order.current.spoken = mine
        setAnswer({ turn: response.turn ?? null, blocked: response.blocked === true })
      } catch {
        // The next read asks again.
      } finally {
        out = false
      }
    }
    void ask()
    const timer = setInterval(ask, BLOCKED_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [api, dest.owner, dest.link, dest.profile, occurrence, turn, asks]) // eslint-disable-line react-hooks/exhaustive-deps
  const heldOn = useCallback(waiting => {
    order.current.spoken = order.current.asked // every read out now was asked before this refusal
    setAnswer({ turn: waiting, blocked: true })
  }, [])
  return [Boolean(turn) && answer?.turn === turn && answer.blocked, heldOn]
}
