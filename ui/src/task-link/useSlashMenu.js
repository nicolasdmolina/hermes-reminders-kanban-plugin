// The slash drawer's controller (task chat parity, ticket 08): what the box's text asks for, which
// row is highlighted and whether the arrows put it there, and what each key does while the drawer
// is open, as the regular Hermes chat composer's (use-composer-trigger.ts and the composer's key
// handler, 0.23.6). The box owns its text and calls `onKeyDown` before its own keys; the drawer is
// CompletionDrawer.jsx. Nothing here is about commands in particular past the rows and their
// rules (lib/slash-commands.js), so an @ drawer can take the same shape.
import { useEffect, useRef, useState } from 'react'

import { ownsEscape } from '../lib/keeps-escape.js'
import { acceptedBy, completion, slashItems, slashQuery, unlisted } from '../lib/slash-commands.js'

// Each drawer's list has its own id, which the box names (the browser page's React has no useId).
let drawers = 0

/**
 * read(): the menu route's answer (GET …/chat/commands). scope: what the list is for (the chat
 * the popup shows): an open drawer reads again when it changes. text: the box. enabled: the box
 * takes commands now (not while a waiting message is open in it). onPick(text): put a pick's text
 * in the box.
 */
export function useSlashMenu({ read, scope = null, text, enabled = true, onPick }) {
  const query = enabled ? slashQuery(text) : null
  // Escape (or a command sent) closes the drawer on the text it was pressed on; typing opens it
  // again.
  const [dismissed, setDismissed] = useState(null)
  const open = query !== null && dismissed !== text
  // The chat's list, read each time the drawer opens; the last one shows while a new read is out,
  // never one read for another chat.
  const [list, setList] = useState({ phase: 'idle', menu: null, scope })
  // The highlighted row, for the query it was set under: a new query starts at the top again.
  const [highlight, setHighlight] = useState({ query, index: 0, explicit: false, keyed: false })
  const reads = useRef(0)
  const mounted = useRef(true)
  useEffect(() => () => void (mounted.current = false), [])
  useEffect(() => {
    if (!open) return
    const asked = ++reads.current
    setList(current => ({ phase: 'loading', menu: current.scope === scope ? current.menu : null, scope }))
    Promise.resolve()
      .then(read)
      .then(
        answer => answer?.status === 'resolved' ? { phase: 'ready', menu: answer.menu } : { phase: 'failed' },
        () => ({ phase: 'failed' })
      )
      .then(next => {
        if (!mounted.current || asked !== reads.current) return
        setList(current => ({ phase: next.phase, menu: next.menu ?? current.menu, scope }))
      })
  }, [open, scope]) // eslint-disable-line react-hooks/exhaustive-deps

  const items = open ? slashItems(list.menu, query) : []
  const known = unlisted(list.menu)
  const same = highlight.query === query
  const active = same ? Math.min(highlight.index, Math.max(items.length - 1, 0)) : 0
  const explicit = same && highlight.explicit
  const [id] = useState(() => `rk-slash-${++drawers}`)

  const pick = item => onPick(completion(item))
  const move = by => setHighlight({ query, index: (active + by + items.length) % items.length, explicit: true, keyed: true })

  /** The box's keys first come here. True: the drawer took the press. */
  const onKeyDown = event => {
    if (!open || event.nativeEvent?.isComposing || event.isComposing) return false
    const plain = !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && plain && items.length) {
      event.preventDefault()
      move(event.key === 'ArrowDown' ? 1 : -1)
      return true
    }
    if (event.key === 'Escape') {
      // One a tooltip or menu above already took is theirs (lib/keeps-escape.js).
      if (!ownsEscape(event)) return false
      event.preventDefault()
      event.stopPropagation()
      setDismissed(text)
      return true
    }
    if (!plain || !['Tab', 'Enter', ' '].includes(event.key)) return false
    const index = acceptedBy(event.key, { query, items, active, explicit, known })
    if (index !== null) {
      event.preventDefault()
      pick(items[index])
      return true
    }
    // Tab never leaves the box while the drawer is open, even with nothing to take yet.
    if (event.key === 'Tab') {
      event.preventDefault()
      return true
    }
    return false
  }

  return {
    open,
    drawer: open
      ? {
          id,
          items,
          active,
          keyed: same && highlight.keyed,
          phase: list.menu ? 'ready' : list.phase,
          onHover: index => setHighlight({ query, index, explicit: false, keyed: false }),
          onPick: pick
        }
      : null,
    // The box's own attributes while the drawer is open: the row the keys act on.
    fieldProps: open ? { 'aria-controls': id, 'aria-activedescendant': items.length ? `${id}-${active}` : undefined } : {},
    onKeyDown,
    /** Shut the drawer on this text (a command sent with it): an answer the box keeps it for shows. */
    close: (on = text) => setDismissed(on)
  }
}
