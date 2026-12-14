// The completion drawer over the task popup's box (task chat parity, ticket 08): the regular Hermes
// chat composer's (trigger-popover.tsx and completion-drawer.tsx, 0.23.6). A glassy card off the
// box's top edge, its rows grouped under small headers, each an icon, a name and a description,
// with the description in full as a tooltip. The pointer highlights a row and a click takes it;
// keys go through the box (useSlashMenu.js), whose caret never leaves it. Styles: task-link.css
// (.rk-drawer).
import { Codicon, Tip } from '@hermes/plugin-sdk'
import { Fragment, useEffect, useRef } from 'react'

const ICONS = { command: 'terminal', skill: 'zap' }

/**
 * id: the list's id (the box names its active row). items: `[{ kind, name, about, group }]`.
 * active: the highlighted row. keyed: the arrows moved it, so the list scrolls to keep it in view
 * (a hover never scrolls). phase: 'loading', 'failed' or 'ready', for an empty list. copy: the
 * host's strings (host-copy.js).
 */
export function CompletionDrawer({ active, copy, id, items, keyed, onHover, onPick, phase }) {
  const list = useRef(null)
  useEffect(() => {
    const box = list.current
    const row = box?.querySelector(`[data-index="${active}"]`)
    if (!keyed || !box || !row) return
    if (active === 0) box.scrollTop = 0
    else if (row.offsetTop < box.scrollTop) box.scrollTop = row.offsetTop
    else if (row.offsetTop + row.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = row.offsetTop + row.offsetHeight - box.clientHeight
  }, [active, keyed])
  return (
    <div aria-label="Commands" className="rk-drawer" data-slot="composer-completion-drawer" id={id} onMouseDown={event => event.preventDefault()} ref={list} role="listbox">
      {items.length === 0 ? (
        phase === 'loading' ? (
          <div className="rk-drawer-empty">
            <Codicon name="loading" size="0.875rem" spinning />
            <span>{copy.lookupLoading}</span>
          </div>
        ) : phase === 'failed' ? (
          <div className="rk-drawer-empty">Couldn't read this chat's commands.</div>
        ) : (
          <div className="rk-drawer-empty" data-stack="">
            <span className="rk-drawer-empty-title">{copy.lookupNoMatches}</span>
            <span>
              {copy.lookupTry} <span className="rk-drawer-mono">/help</span>.
            </span>
          </div>
        )
      ) : (
        items.map((item, index) => (
          <Fragment key={`${item.kind}:${item.name}`}>
            {item.group !== items[index - 1]?.group && (
              <div className="rk-drawer-group" data-first={index === 0 ? '' : undefined} role="presentation">
                {item.group}
              </div>
            )}
            <Tip delayDuration={400} label={item.about || undefined} side="right">
              <div
                aria-selected={index === active}
                className="rk-drawer-row"
                data-highlighted={index === active ? '' : undefined}
                data-index={index}
                id={`${id}-${index}`}
                onClick={() => onPick(item)}
                onMouseEnter={() => index !== active && onHover(index)}
                role="option"
              >
                <span aria-hidden className="rk-drawer-icon" data-ref={item.kind}>
                  <Codicon name={ICONS[item.kind] ?? 'terminal'} size="0.875rem" />
                </span>
                <span className="rk-drawer-name">/{item.name}</span>
                {item.about && <span className="rk-drawer-about">{item.about}</span>}
              </div>
            </Tip>
          </Fragment>
        ))
      )}
    </div>
  )
}
