// The chat bar both composers share (the reply or review box, and Message Hermes while a task is
// with Hermes): the regular Hermes chat composer's surface at the popup's size, with its controls
// inside the box at the bottom right. Which box a task state gets is lib/composer-mode.js.
// Styles: task-link.css (.rk-composer).
import { Button, Codicon, composerInputBacking, KbdGroup, PRIMARY_ICON_BTN, Tip } from '@hermes/plugin-sdk'

/** A composer's draft (and any send still unanswered) kept in localStorage. */
export const store = {
  read(key) {
    try {
      return JSON.parse(localStorage.getItem(key) || 'null')
    } catch {
      return null
    }
  },
  write(key, value) {
    try {
      if (value) localStorage.setItem(key, JSON.stringify(value))
      else localStorage.removeItem(key)
    } catch {
      // Private window or blocked storage: the draft still lives in component state.
    }
  },
  /** The kept keys that start with `prefix`, in a steady order. */
  keys(prefix) {
    try {
      return Object.keys(localStorage).filter(key => key.startsWith(prefix)).sort()
    } catch {
      return []
    }
  }
}

/** A send's idempotency key: a retry posts the same one. */
export const newKey = () =>
  globalThis.crypto?.randomUUID?.() ?? `rk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`

/** A touch keyboard: Return adds a line there (it has no Shift+Return) and the button sends. */
export const coarsePointer = () => typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches)

/**
 * The surface: the field, with its controls (children) at the bottom right. above: a strip inside
 * the surface over the field (the edit banner). drawer: a completion drawer floating off the
 * surface's top edge (CompletionDrawer.jsx), and fieldProps the field's attributes that name its
 * active row. The fill is the host's own backing (composerInputBacking); the border is drawn
 * here, because the host paints its composer's from a rule on its own element that a plugin's
 * markup never matches.
 */
export function ComposerField({ above = null, busy = false, children, disabled = false, drawer = null, field, fieldProps = {}, hidden = false, label, leading = null, maxLength, onChange, onKeyDown, onPaste, placeholder, readOnly = false, value }) {
  return (
    <div className="rk-composer" data-busy={busy ? 'true' : undefined} data-leading={leading ? 'true' : undefined} hidden={hidden}>
      <div aria-hidden className={`rk-composer-backing ${composerInputBacking}`} />
      {drawer}
      {above}
      <div className="rk-composer-row">
        {leading && <div className="rk-composer-leading">{leading}</div>}
        <textarea
          {...fieldProps}
          aria-label={label}
          className="rk-composer-field"
          disabled={disabled}
          maxLength={maxLength}
          onChange={onChange}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          placeholder={placeholder}
          readOnly={readOnly}
          ref={field}
          rows={1}
          value={value}
        />
        <div className="rk-composer-controls">{children}</div>
      </div>
    </div>
  )
}

/**
 * The strip over the field while a waiting message is open in it, as the regular chat shows one
 * (the host's QueuedEditBanner, not exported): what the box holds, with Cancel and Save.
 * copy: the host's strings (host-copy.js). busy: a save is on its way.
 */
export function EditBanner({ busy = false, canSave = true, copy, onCancel, onSave }) {
  const quiet = event => event.preventDefault()
  return (
    <div className="rk-edit-banner">
      <span className="rk-edit-label">{copy.editingQueuedInComposer}</span>
      <span className="rk-edit-actions">
        <Button className="rk-edit-btn" data-act="cancel-edit" disabled={busy} onClick={onCancel} onMouseDown={quiet} size="xs" variant="ghost">
          {copy.cancel}
        </Button>
        <Button className="rk-edit-btn" data-act="save-edit" disabled={busy || !canSave} onClick={onSave} onMouseDown={quiet} size="xs">
          {copy.save}
        </Button>
      </span>
    </div>
  )
}

/** A control's name with its key beside it, as the host's tooltips show a shortcut. */
export function KeyTip({ keys = null, label, sub = null }) {
  return (
    <span className="rk-key-tip">
      <span>{label}</span>
      {keys && !coarsePointer() && <KbdGroup keys={keys} size="sm" variant="inverted" />}
      {sub && <span className="rk-key-tip-sub">{sub}</span>}
    </span>
  )
}

/**
 * The host's round primary button (PRIMARY_ICON_BTN): an arrow that sends, a spinner while it
 * works, or the filled square that stops Hermes. A press never takes the caret out of the box.
 * label: its name (the tooltip, and what a screen reader says). tip: tooltip words when they
 * differ from the name. keys: the key that does the same.
 */
export function RoundButton({ disabled, keys = null, kind = 'send', label, onClick, spinning = false, tip = label }) {
  return (
    <Tip label={<KeyTip keys={keys} label={tip} />}>
      <button aria-label={label} className={`rk-send ${PRIMARY_ICON_BTN}`} data-kind={kind} disabled={disabled} onClick={onClick} onMouseDown={event => event.preventDefault()} type="button">
        {spinning ? <Codicon name="loading" size="0.875rem" spinning /> : kind === 'stop' ? <span aria-hidden className="rk-stop-square" /> : <Codicon name="arrow-up" size="0.875rem" />}
      </button>
    </Tip>
  )
}
