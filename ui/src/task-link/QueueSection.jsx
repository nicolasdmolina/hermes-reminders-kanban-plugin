// The messages waiting above Message Hermes, laid out as the regular chat composer lays out its
// queue (the host's queue-panel.tsx, status-section.tsx and status-row.tsx, none of them exported):
// a "{n} Queued" header that opens the rows, closed until pressed as in the host. It counts the
// rows that will be sent, and reads "{n} Not sent" when none will (lib/chat-queue.js queueLabel).
// A closed section still shows the rows that need the person (a send to retry, a row with
// something to say), the way the host keeps a lost turn on screen, and the row open in the box,
// so Up shows what it opened. Each row: the leading Delete, the comment glyph, the
// text on two lines with Expand for a long one, a secondary line for its state, and the Edit and
// Steer icon buttons that show on hover or when the keyboard reaches the row. A row's files and
// pictures (ticket 07) list under its words as chips, the words left out when there are none.
// Which controls a row has is the server's `can` list (lib/chat-queue.js), never worked out here.
// Styles: task-link.css (.rk-queue).
import { Codicon, DisclosureCaret, icons, Tip } from '@hermes/plugin-sdk'
import { useState } from 'react'

import { queueLabel } from '../lib/chat-queue.js'
import { AttachmentChips } from './AttachmentChips.jsx'
import { KeyTip } from './ComposerField.jsx'

// The host's rule for a row two lines may not show in full.
const long = text => text.length > 140 || text.includes('\n')

/** A row's icon button: its name is the tooltip and what a screen reader says; `sub` (what the
 *  press costs) is under the name, and read after it. */
function RowButton({ act, children, keys = null, label, sub = null, ...props }) {
  return (
    <Tip label={<KeyTip keys={keys} label={label} sub={sub} />}>
      <button aria-description={sub ?? undefined} aria-label={label} className="rk-queue-btn" data-act={act} type="button" {...props}>
        {children}
      </button>
    </Tip>
  )
}

/**
 * rows: what waits, oldest first (lib/chat-queue.js queueRows). copy: the host's composer strings
 * (host-copy.js). states: a row phase's secondary line. notice: { id, text } for the row a refusal
 * is about. editing: the id of the row open in the box. busy: ids with a Remove on its way.
 * keys: { edit, steer }, the rows the box's Up and Enter act on, so their buttons name the key.
 * steerCost: what Steer costs, under its name.
 */
export function QueueSection({ busy, copy, editing = null, keys = {}, notice = null, onEdit, onRemove, onRetry, onSteer, rows, states, steerCost }) {
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState(() => new Set())
  // The count for a screen reader, said politely when it changes: a message went onto the line,
  // or Hermes took one. It is here with nothing waiting too, because a region that appears with
  // its words already in it is not announced. It is text only, so the caret stays where it is.
  const label = queueLabel(rows, copy.queued)
  const count = (
    <p aria-live="polite" className="rk-sr" role="status">
      {label}
    </p>
  )
  if (!rows.length) return count
  const idOf = row => row.id ?? row.key
  const toggle = id =>
    setExpanded(current => {
      const next = new Set(current)
      if (!next.delete(id)) next.add(id)
      return next
    })
  // What the row says in words: a refusal about it, or why its send was not taken (`note`).
  const says = row => (notice && notice.id === idOf(row) ? notice.text : (row.note ?? null))
  const needsYou = row => row.can.includes('retry') || Boolean(says(row))

  const renderRow = row => {
    const id = idOf(row)
    const isEditing = editing !== null && editing === id
    const isExpanded = expanded.has(id)
    const said = says(row)
    const state = states[row.phase]
    const waiting = busy.has(row.id)
    return (
      <li className="rk-queue-row" data-editing={isEditing ? 'true' : undefined} data-phase={row.phase} key={row.key ?? row.id}>
        <span className="rk-queue-dismiss">
          {row.can.includes('remove') && (
            <RowButton act="remove" disabled={waiting} label={copy.queueDelete} onClick={() => onRemove(row)}>
              <Codicon name="close" size="0.8rem" />
            </RowButton>
          )}
        </span>
        <span aria-hidden className="rk-queue-glyph">
          <Codicon name="comment" size="0.8rem" />
        </span>
        <div className="rk-queue-content">
          {(row.text || !row.attachments?.length) && (
            <p className="rk-queue-text" data-expanded={isExpanded ? 'true' : undefined}>
              {row.text}
            </p>
          )}
          <AttachmentChips items={row.attachments} />
          {(state || said || isEditing) && (
            <div className="rk-queue-sub">
              {state && <span data-tone={row.phase === 'not_sent' ? 'danger' : undefined}>{state}</span>}
              {said && (
                <span data-tone="danger" role="alert">
                  {said}
                </span>
              )}
              {isEditing && <span className="rk-queue-editing">{copy.editingInComposer}</span>}
            </div>
          )}
        </div>
        <div className="rk-queue-actions" data-shown={isEditing || needsYou(row) ? 'true' : undefined}>
          {long(row.text) && (
            <RowButton act="expand" aria-expanded={isExpanded} label={isExpanded ? copy.queueCollapse : copy.queueExpand} onClick={() => toggle(id)}>
              <Codicon className="rk-queue-chevron" name="chevron-down" size="0.75rem" />
            </RowButton>
          )}
          {row.can.includes('retry') && (
            <button className="rk-queue-retry" data-act="retry" onClick={() => onRetry(row)} type="button">
              Retry
            </button>
          )}
          {onEdit && row.can.includes('edit') && (
            <RowButton act="edit" disabled={waiting || (editing !== null && !isEditing)} keys={keys.edit === id ? ['↑'] : null} label={copy.queueEdit} onClick={() => onEdit(row)}>
              <icons.Pencil className="rk-queue-icon" />
            </RowButton>
          )}
          {row.can.includes('steer') && (
            <RowButton act="steer" disabled={waiting || isEditing} keys={keys.steer === id ? ['↵'] : null} label={copy.queueSteer} onClick={() => onSteer(row)} sub={steerCost}>
              <icons.SteeringWheel className="rk-queue-icon" />
            </RowButton>
          )}
        </div>
      </li>
    )
  }

  const shown = open ? rows : rows.filter(row => needsYou(row) || editing === idOf(row))
  return (
    <>
      {count}
      <div className="rk-queue">
        <button aria-expanded={open} className="rk-queue-trigger" onClick={() => setOpen(was => !was)} type="button">
          <DisclosureCaret className="rk-queue-caret" open={open} size="1em" />
          <span aria-hidden className="rk-queue-glyph">
            <Codicon name="layers" size="0.8rem" />
          </span>
          <span className="rk-queue-label">{label}</span>
        </button>
        {shown.length > 0 && (
          <ol aria-label="Waiting to send" className="rk-queue-body">
            {shown.map(renderRow)}
          </ol>
        )}
      </div>
    </>
  )
}
