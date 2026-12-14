// What a slash command typed in the task popup's box answered (task chat parity, ticket 08): the
// regular chat shows a command's output in its transcript (`slash:/cmd`), which here is Hermes'
// own, so the answer sits right above the box until the next command or its close button. A
// command that runs only in Hermes says so with Open in Hermes, which opens the task's chat with
// the command in its box. Styles: task-link.css (.rk-command).
import * as sdk from '@hermes/plugin-sdk'
import { Button, Codicon, Tip } from '@hermes/plugin-sdk'

/**
 * answer: { kind: 'output' | 'hermes', command, text? }. onOpen: opens the chat in Hermes, or null
 * where this popup can't. opening: an open is on its way.
 */
export function CommandAnswer({ answer, onClose, onOpen = null, opening = false }) {
  const elsewhere = answer.kind === 'hermes'
  const text = answer.text || (elsewhere ? (onOpen ? 'Runs in Hermes.' : "Runs in Hermes. Type it in the task's chat there.") : '')
  return (
    <div className="rk-command" data-kind={answer.kind} role="status">
      <div className="rk-command-head">
        <span className="rk-command-name">{answer.command}</span>
        <span className="rk-command-actions">
          {elsewhere && onOpen && (
            <Button className="rk-command-open" data-act="open-in-hermes" disabled={opening} onClick={onOpen} onMouseDown={event => event.preventDefault()} size="xs" variant="ghost">
              Open in Hermes
            </Button>
          )}
          <Tip label="Close">
            <button aria-label="Close" className={`rk-command-close ${sdk.GHOST_ICON_BTN ?? ''}`} onClick={onClose} onMouseDown={event => event.preventDefault()} type="button">
              <Codicon name="close" size="0.75rem" />
            </button>
          </Tip>
        </span>
      </div>
      {text && <pre className="rk-command-text">{text}</pre>}
    </div>
  )
}
