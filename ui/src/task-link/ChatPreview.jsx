// The task's Hermes chat as T3 Code folds a turn (ui/src/lib/turn-fold.js holds the rules).
// Rows sit in core chat's anatomy, like the rest of the conversation: your words in the bordered
// bubble, Hermes' in full-width prose, and the work as quiet scaffold lines in the Hermes column.
// Files and pictures that went with your words list under them as chips (ticket 07).
// T3's shapes: the fold row is its label then a chevron, the time at the far end, over a hairline;
// "Working for {timer}" takes the same place while the turn runs; the live step shines.
import { Codicon, MessageTextContent, Tip } from '@hermes/plugin-sdk'
import { useEffect, useState } from 'react'

import { formatWorkingTimer } from '../lib/turn-fold.js'
import { AttachmentChips } from './AttachmentChips.jsx'
import { useMessageFiles } from './MessageFiles.jsx'
import { FULL, stamp } from './stamp.js'

// When a task delivered more than once, each result says which one Accept takes.
export const ROUND = { latest: 'Hermes · Revised result', earlier: 'Hermes · Earlier result' }

/** The rows from withBoard (turn-fold.js); `board` draws the board's own lines (an Accept, a stop's
 *  note). `files`: where a message's file previews are read from (MessageFiles.jsx); without it a
 *  path stays text. A message MessageFiles calls inert is drawn with the host's own links off. */
export function ChatRows({ rows, onToggle, skew = 0, board, files = null }) {
  return rows.map(row => (row.kind === 'board' ? <li key={row.id}>{board(row)}</li> : <ChatRow files={files} key={row.id} onToggle={onToggle} row={row} skew={skew} />))
}

function Label({ at, who }) {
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

function ChatRow({ files, row, onToggle, skew }) {
  // A message's paths are links, and the one clicked shows its preview under the message.
  const named = useMessageFiles(row, files)
  switch (row.kind) {
    case 'user':
      if (row.text == null) return null
      return (
        <li className="rk-msg rk-msg-you" data-row={row.kind} ref={named.ref} tabIndex={-1} {...named.on}>
          <Label at={row.at} who={row.steer ? 'You · Steered' : row.asks === 'changes' ? 'You · Asked for changes' : 'You'} />
          {(row.text || !row.attachments?.length) && (
            <div className="rk-user-bubble">
              <MessageTextContent media={false} previewOnly={named.inert} text={named.text} />
            </div>
          )}
          <AttachmentChips items={row.attachments} />
          {named.preview}
        </li>
      )
    case 'assistant':
    case 'handback':
      return (
        <li className="rk-msg rk-msg-hermes" data-folded={row.folded || undefined} data-partial={row.partial || undefined} data-row={row.kind} ref={named.ref} {...named.on}>
          {!row.folded && <Label at={row.at} who={ROUND[row.round] ?? 'Hermes'} />}
          {row.partial ? (
            // A run that ended before finishing (lib/partial-result.js): its last words, set apart.
            <section aria-label="Partial result" className="rk-partial">
              <p className="rk-partial-head">
                <Codicon className="rk-partial-mark" name="warning" size="0.75rem" />
                <span className="rk-partial-title">Partial result</span>
                <span className="rk-partial-why">Hermes stopped before finishing.</span>
              </p>
              <div className="rk-msg-prose" data-slot="aui_assistant-message-content">
                <MessageTextContent previewOnly={named.inert} text={named.text} />
                {named.preview}
              </div>
            </section>
          ) : (
            <div className="rk-msg-prose" data-slot="aui_assistant-message-content">
              <MessageTextContent previewOnly={named.inert} text={named.text} />
              {named.preview}
            </div>
          )}
        </li>
      )
    case 'reasoning':
      return (
        <li className="rk-work" data-folded={row.folded || undefined} data-row="reasoning">
          <span className="rk-work-label">{row.text.replace(/\s+/g, ' ')}</span>
        </li>
      )
    case 'tool':
      return (
        <li className="rk-work" data-folded={row.folded || undefined} data-row="tool" data-status={row.status}>
          <span className="rk-work-label">{row.label}</span>
          {row.status === 'failed' && (
            <Tip label={row.error || 'This step failed'}>
              <span aria-label="Failed" className="rk-work-mark" role="img">
                <Codicon name="close" size="0.75rem" />
              </span>
            </Tip>
          )}
          {row.status === 'stopped' && <span className="rk-work-meta">Stopped</span>}
        </li>
      )
    case 'fold':
      return (
        <li className="rk-fold" data-row="fold">
          <button aria-expanded={row.expanded} className="rk-fold-toggle" onClick={() => onToggle(row.id)} type="button">
            <span>{row.label}</span>
            <Codicon name={row.expanded ? 'chevron-down' : 'chevron-right'} size="0.875rem" />
          </button>
          {row.at && (
            <Tip label={FULL.format(new Date(row.at * 1000))}>
              <time className="rk-fold-time" dateTime={new Date(row.at * 1000).toISOString()}>
                {stamp(row.at)}
              </time>
            </Tip>
          )}
        </li>
      )
    case 'working':
      return (
        <li className="rk-fold" data-row="working">
          <span className="rk-fold-label" role="status">
            Working for <WorkingTimer since={row.since} skew={skew} />
          </span>
        </li>
      )
    case 'live':
      return (
        <li className="rk-work" data-row="live" data-tool={row.tool || undefined}>
          <span className="rk-work-label rk-shine" data-text={row.label}>
            {row.label}
          </span>
        </li>
      )
    case 'stopped':
      return (
        <li className="rk-work" data-row="stopped">
          <span className="rk-work-label">{row.label}</span>
        </li>
      )
    case 'error':
      return (
        <li className="rk-work" data-row="error" role="note">
          <Codicon name="warning" size="0.75rem" />
          <span className="rk-work-label rk-work-error">{row.text}</span>
        </li>
      )
    default:
      return null
  }
}

/** T3's working timer: seconds since the turn's prompt, by Hermes' clock (skew corrects for a phone's). */
function WorkingTimer({ since, skew }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [])
  const [mounted] = useState(() => Date.now() / 1000 - skew)
  const start = Number.isFinite(since) ? since : mounted
  return <span className="rk-fold-timer">{formatWorkingTimer(now / 1000 - skew - start)}</span>
}
