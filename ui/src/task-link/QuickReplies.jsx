// Quick replies (#171): a question's Choices as a numbered picker in place of the reply box, like the
// question picker in T3 Code and Claude Code. Clicking a row or pressing its number sends that choice
// at once; the last row, "Type your own", opens the reply box in its place. Nothing is focused or
// picked to start with, so Enter alone sends nothing. State: quickPicker() in ui/src/lib/quick-replies.js.
import { Codicon } from '@hermes/plugin-sdk'
import { useEffect, useRef } from 'react'

import { quickKey } from '../lib/quick-replies.js'

const FIELDS = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]'

export function QuickReplies({ onOwn, onPick, picker, sending }) {
  const group = useRef(null)
  const latest = useRef({ picker, onOwn, onPick })
  latest.current = { picker, onOwn, onPick }

  // A row's number works anywhere in the task's dialog (or the browser page), except in a field.
  useEffect(() => {
    const onKeyDown = event => {
      const own = group.current
      const scope = own?.closest('[role="dialog"]') ?? own?.ownerDocument.body
      // A reply box hidden by choices that arrived late leaves focus on the page itself.
      const here = scope?.contains(event.target) || event.target === own?.ownerDocument.body
      if (!scope || event.defaultPrevented || !here) return
      const action = quickKey(latest.current.picker, {
        key: event.key,
        typing: Boolean(event.target.closest?.(FIELDS)) || event.isComposing,
        modified: event.metaKey || event.ctrlKey || event.altKey,
        repeat: event.repeat
      })
      if (!action) return
      event.preventDefault()
      if (action.own) latest.current.onOwn()
      else latest.current.onPick(action.pick)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  return (
    <div aria-label="Choices" className="rk-quick" ref={group} role="group">
      {picker.rows.map((row, index) => (
        <button
          aria-disabled={row.enabled ? undefined : 'true'}
          aria-keyshortcuts={String(row.number)}
          aria-label={row.retry ? `Retry: ${row.text}` : undefined}
          className="rk-quick-row"
          data-picked={row.picked ? 'true' : undefined}
          key={index}
          onClick={() => row.enabled && onPick(index)}
          type="button"
        >
          <span aria-hidden className="rk-quick-num">
            {row.number}
          </span>
          <span className="rk-quick-text">{row.text}</span>
          {row.picked && sending ? (
            <Codicon name="loading" size="0.875rem" spinning />
          ) : row.retry ? (
            <span className="rk-quick-retry">
              <Codicon name="debug-restart" size="0.75rem" />
              Retry
            </span>
          ) : row.picked ? (
            <Codicon name="check" size="0.875rem" />
          ) : null}
        </button>
      ))}
      {!picker.own.open && (
        <button
          aria-disabled={picker.own.enabled ? undefined : 'true'}
          aria-keyshortcuts={String(picker.own.number)}
          className="rk-quick-row"
          data-own="true"
          onClick={() => picker.own.enabled && onOwn()}
          type="button"
        >
          <span aria-hidden className="rk-quick-num">
            {picker.own.number}
          </span>
          <span className="rk-quick-text">Type your own</span>
        </button>
      )}
    </div>
  )
}
