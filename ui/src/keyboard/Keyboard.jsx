// The Reminders page's keyboard: one key handler on the page root that runs the commands in
// lib/keys.js, and the `?` list of every shortcut. The host's `keybinds` area can't hold these: a
// contributed keybind has no page scope, and the host claims its key on every page before running
// it, so a bound J would also fire in a chat, where a bare letter otherwise starts typing into the
// composer. The handler lives on the page root instead and sees only keys pressed inside the page.
import { Button, Codicon, Dialog, DialogContent, DialogTitle, Input, KbdGroup } from '@hermes/plugin-sdk'
import { Fragment, useCallback, useEffect, useRef, useState } from 'react'

import { focusLeftBehind } from '../lib/focus.js'
import { keyContext, leaveFocus, nextFocus, resolveKey, shortcutRows } from '../lib/keys.js'
import { defineStyles } from '../styles.js'
import css from './keyboard.css'

defineStyles(css)

/**
 * Keys for the page. Put `onKeyDown`, `ref={root}` and `tabIndex={-1}` on the page root (so a
 * click on empty space keeps keys on the page), pass `board` to the layout that lays out cards
 * (the board or the list), and render `dialog`. The layout fills `board.current` with
 * `{ layout, from(element), at(stop), entry(), next? }`: its columns as `nextFocus` reads them, the
 * stop an element is, the element for a stop, the card that takes focus from outside (the layout's
 * Tab stop), and how focus moves when not as on the board (the list: `nextListFocus`).
 * `onCreate(column, from)` opens the new-reminder form for a column, from the element C was pressed
 * on. `onSnooze(cardId)` opens a card's snooze menu and says whether it could (only a Needs you
 * card can be snoozed). `onLayout(from)` shows the other layout, keeping focus on the reminder V
 * was pressed on, and says whether it could (only a board on screen has one).
 */
export function usePageKeys({ editor, onOpen, onCreate, onSnooze, onLayout }) {
  const board = useRef(null)
  const [list, setList] = useState(null)
  // Opening the page leaves focus where the person was (the sidebar entry they picked, or nowhere):
  // the page takes it, so its keys work without a click first. A field or dialog keeps it, and so
  // does a control the page's own handoffs focused (back from setup, the lists button): this effect
  // runs after theirs, which the page declares before calling this hook.
  const page = useRef(null)
  const entered = useRef(false)
  const root = useCallback(node => {
    page.current = node
    entered.current = Boolean(node)
  }, [])
  useEffect(() => {
    if (!entered.current) return
    entered.current = false
    const node = page.current
    const active = node?.ownerDocument.activeElement
    if (!node || node.contains(active)) return
    const ctx = keyContext(active, node)
    if (!ctx.typing && !ctx.overlay) node.focus({ preventScroll: true })
  })

  const walk = (target, direction) => {
    const nav = board.current
    if (!nav) return null
    const next = nav.next ?? nextFocus
    const from = nav.from(target)
    if (!from) return nav.entry() ?? nav.at(next(nav.layout, null, direction))
    return nav.at(next(nav.layout, from, direction))
  }

  const run = (command, target) => {
    const card = target.closest?.('[data-rk-card]')
    switch (command.id) {
      case 'focus.down':
      case 'focus.up':
      case 'focus.left':
      case 'focus.right': {
        const next = walk(target, command.id.slice('focus.'.length))
        if (!next) return false
        next.focus()
        next.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        return true
      }
      case 'card.open':
        onOpen(card.dataset.cardId)
        return true
      case 'card.moveLeft':
      case 'card.moveRight':
        editor.keyMove(card.dataset.cardId, command.id === 'card.moveRight' ? 1 : -1)
        return true
      case 'card.complete': {
        // Focus moves on to the card below (or above, or in the next column) as this one leaves;
        // a card alone on the board takes focus along into Done. The list walks its own way.
        const nav = board.current
        const from = nav?.from(card)
        const next = from ? nav.at(leaveFocus(nav.layout, from, nav.next)) : null
        editor.complete(card.dataset.cardId, next?.dataset.cardId ?? null)
        return true
      }
      case 'card.snooze':
        return Boolean(onSnooze?.(card.dataset.cardId))
      case 'undo':
        editor.undo()
        return true
      case 'card.create': {
        const column = card ? editor.cards.find(entry => entry.id === card.dataset.cardId)?.column : null
        onCreate?.(column ?? 'To do', target)
        return true
      }
      case 'layout.toggle':
        return Boolean(onLayout?.(target))
      case 'shortcuts.open':
        setList({ from: target })
        return true
      default:
        return false
    }
  }

  const onKeyDown = event => {
    // A key the host or a control on the page already took (type-to-focus, a drag's Escape).
    if (event.defaultPrevented) return
    const command = resolveKey(event, keyContext(event.target, event.currentTarget, { editor: Boolean(editor) }))
    if (!command || command.by) return
    if (run(command, event.target)) event.preventDefault()
  }

  const dialog = list && <ShortcutList from={list.from} onClose={() => setList(null)} />
  return { board, dialog, onKeyDown, root }
}

const BODY = 'flex flex-col gap-0 overflow-hidden p-0 rk-keys-body'

/** Every shortcut from the command table, narrowed as the person types. Closing hands focus back
 *  to where `?` was pressed. */
export function ShortcutList({ from, onClose }) {
  const [query, setQuery] = useState('')
  const search = useRef(null)
  const rows = shortcutRows(query)
  return (
    <Dialog onOpenChange={open => !open && onClose()} open>
      <DialogContent
        aria-describedby={undefined}
        bodyClassName={BODY}
        className="rk-keys-dialog max-w-none"
        onCloseAutoFocus={event => {
          event.preventDefault()
          if (focusLeftBehind(event, document) && from?.isConnected) from.focus()
        }}
        onOpenAutoFocus={event => {
          event.preventDefault()
          search.current?.focus()
        }}
        showCloseButton={false}
        style={{ width: 'min(26rem, 94vw)' }}
      >
        <div className="rk-keys">
          <div className="rk-keys-bar">
            <DialogTitle className="rk-keys-title">Keyboard shortcuts</DialogTitle>
            <Button aria-label="Close" onClick={onClose} size="icon-xs" type="button" variant="ghost">
              <Codicon name="close" />
            </Button>
          </div>
          <div className="rk-keys-search">
            <Input
              aria-label="Search shortcuts"
              onChange={event => setQuery(event.target.value)}
              placeholder="Search shortcuts"
              prefix={<Codicon name="search" size="0.8rem" />}
              ref={search}
              value={query}
            />
          </div>
          {rows.length ? (
            <ul aria-label="Shortcuts" className="rk-keys-list">
              {rows.map(row => (
                <li className="rk-keys-row" key={row.id}>
                  <span className="rk-keys-label">{row.label}</span>
                  <span className="rk-keys-caps">
                    {row.keys.map((caps, index) => (
                      <Fragment key={index}>
                        {index > 0 && <span className="rk-keys-or">or</span>}
                        <KbdGroup keys={caps} />
                      </Fragment>
                    ))}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="rk-keys-empty" role="status">
              No shortcuts match
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
