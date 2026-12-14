// @ references in the task popup's box (task chat parity, ticket 10), as the regular Hermes chat
// offers them: typing `@` lists what Hermes can attach from the task chat's own folder (its
// `complete.path`, through reminders_kanban/api/chat-mentions-contract.md), narrowing as the word
// grows. Up and Down move, Enter or a click puts the reference in, Tab goes into a folder,
// Backspace at the end of a path goes back up, Escape closes the list. The decisions are
// lib/mentions.js; this keeps the caret, asks Hermes (60 ms after the last key, each word once
// per chat while the popup is open) and draws the host's list over the box. While a word's rows
// are on their way the last word's stay on screen, marked busy: Enter, Tab and a click take none
// of them. Rows from a chat that another replaced never stay.
import { Codicon, useI18n } from '@hermes/plugin-sdk'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { ownsEscape } from '../lib/keeps-escape.js'
import { askedWord, climbed, KIND_ICONS, listKey, MENTION_ENGLISH, mentionAt, moved, picked, rowsFor, SCOPE_LABELS } from '../lib/mentions.js'
import { mentionsPath } from '../lib/task-link.js'

// The host's wait after a key before it asks (use-live-completion-adapter.ts).
const WAIT_MS = 60
let lists = 0

function useMentionCopy() {
  const { t } = useI18n()
  const copy = {}
  for (const [name, english] of Object.entries(MENTION_ENGLISH)) copy[name] = typeof t?.composer?.[name] === 'string' ? t.composer[name] : english
  return copy
}

/**
 * The box's `@` list. text and setText: the box. field: its element. enabled: false while the
 * box takes no typing. chat: the task's chat (its id), whose folder Hermes lists: another chat
 * asks again. Returns { open, list (the list to draw over the box), onKeyDown (true: the key was
 * the list's), fieldProps (for the field: caret tracking and the list's names) }.
 */
export function useMentions({ api, dest, occurrence, chat = null, field, text, setText, enabled = true }) {
  const copy = useMentionCopy()
  const [id] = useState(() => `rk-mentions-${++lists}`)
  // Where the caret sits while the box has it (null: no caret, so no list).
  const [caret, setCaret] = useState(null)
  // The word Escape or a pick closed (`start:query`): it stays closed until it changes.
  const [closed, setClosed] = useState(null)
  const [active, setActive] = useState(0)
  // Hermes' rows by the chat and the path asked (task, occurrence and word), and the last ones shown.
  const [answers, setAnswers] = useState({})
  const shown = useRef({ chat: null, start: null, rows: [] })
  const nextCaret = useRef(null)

  const mention = enabled && caret !== null ? mentionAt(text, caret) : null
  const key = mention && `${mention.start}:${mention.query}`
  const open = Boolean(mention) && closed !== key
  const path = open ? mentionsPath(dest, occurrence, askedWord(mention.query)) : null
  const asked = path === null ? null : `${chat ?? ''}|${path}`
  const answered = asked !== null && Object.hasOwn(answers, asked)
  const loading = open && !answered
  // While the next rows for the same word are on their way the last ones stay, so the list
  // never blinks between keys; they are an earlier word's, so nothing takes them (`loading`).
  // Another chat's never stay: its folder is not this one's.
  if (open && answered) shown.current = { chat, start: mention.start, rows: rowsFor(mention.query, answers[asked]) }
  const rows = open && shown.current.start === mention.start && shown.current.chat === chat ? shown.current.rows : []

  useEffect(() => {
    if (!asked || answered) return
    let live = true
    const timer = setTimeout(async () => {
      let items = []
      try {
        const answer = await api.get(path)
        items = answer?.status === 'resolved' && Array.isArray(answer.items) ? answer.items : []
      } catch {
        // No list from Hermes: the starters show, as in the regular chat.
      }
      if (live) setAnswers(current => ({ ...current, [asked]: items }))
    }, WAIT_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [asked, answered]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => setActive(0), [key])
  // A closed word is forgotten once it is gone (the caret in the box, in no word): typed anew, it
  // opens. A blur keeps it, so coming back to the same word leaves it closed.
  useEffect(() => {
    if (closed !== null && caret !== null && !key) setClosed(null)
  }, [closed, caret, key])
  const highlighted = Math.min(active, Math.max(0, rows.length - 1))

  useLayoutEffect(() => {
    if (nextCaret.current === null || !field.current) return
    field.current.setSelectionRange(nextCaret.current, nextCaret.current)
    nextCaret.current = null
  })

  const listRef = useRef(null)
  useLayoutEffect(() => {
    const list = listRef.current
    const row = list?.querySelector('[data-highlighted]')
    if (!row) return
    // Scrolled inside the list only, never the popup behind it.
    if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop
    else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight
  }, [highlighted, rows])

  // A pick moves the caret once the box shows its words (nextCaret): a select event before that
  // reads the caret where it was, and is not the person's.
  const track = element => {
    if (nextCaret.current !== null) return
    setCaret(element && element.selectionStart === element.selectionEnd ? element.selectionStart : null)
  }

  const apply = next => {
    setText(next.text)
    nextCaret.current = next.caret
    setCaret(next.caret)
    const after = mentionAt(next.text, next.caret)
    setClosed(next.open || !after ? null : `${after.start}:${after.query}`)
  }

  const pick = (row, into = false) => {
    if (!mention || !row || loading) return
    apply(picked(text, mention, row, { into }))
    field.current?.focus({ preventScroll: true })
  }

  const onKeyDown = event => {
    if (!open) return false
    if (event.key === 'Escape' && !ownsEscape(event)) return false
    const element = field.current
    const atEnd = Boolean(element) && element.selectionStart === element.selectionEnd && element.selectionStart === mention.start + mention.length
    const action = listKey(event, { rows, loading, atEnd })
    if (!action) return false
    const up = action.do === 'climb' ? climbed(text, mention) : null
    if (action.do === 'climb' && !up) return false
    event.preventDefault()
    event.stopPropagation()
    if (action.do === 'move') setActive(moved(highlighted, action.by, rows.length))
    else if (action.do === 'pick') pick(rows[highlighted], action.into)
    else if (action.do === 'climb') apply({ ...up, open: true })
    else if (action.do === 'close') setClosed(key)
    return true
  }

  const optionId = at => `${id}-${at}`
  const fieldProps = {
    onSelect: event => track(event.currentTarget),
    onBlur: () => setCaret(null),
    'aria-autocomplete': 'list',
    ...(open ? { 'aria-controls': id, ...(rows.length ? { 'aria-activedescendant': optionId(highlighted) } : {}) } : {})
  }

  const list = open && (
    <div aria-busy={loading ? 'true' : undefined} aria-label="References" className="rk-mentions" id={id} onMouseDown={event => event.preventDefault()} ref={listRef} role="listbox">
      {mention.scope && <div className="rk-mentions-group">{SCOPE_LABELS[mention.scope]}</div>}
      {rows.length === 0 ? (
        loading ? (
          <div className="rk-mentions-wait">
            <Codicon name="loading" size="0.75rem" spinning />
            <span>{copy.lookupLoading}</span>
          </div>
        ) : (
          <div className="rk-mentions-empty">
            <p>{copy.lookupNoMatches}</p>
            <p>
              {copy.lookupTry} <code>@file:</code> {copy.lookupOr} <code>@folder:</code>.
            </p>
          </div>
        )
      ) : (
        rows.map((row, at) => (
          <button
            aria-selected={at === highlighted}
            className="rk-mention"
            data-highlighted={at === highlighted ? '' : undefined}
            data-kind={row.kind}
            id={optionId(at)}
            key={`${row.text}|${at}`}
            onClick={() => pick(row)}
            onMouseEnter={() => setActive(at)}
            role="option"
            tabIndex={-1}
            type="button"
          >
            <span aria-hidden className="rk-mention-icon" data-ref={row.kind}>
              <Codicon name={KIND_ICONS[row.kind] ?? KIND_ICONS.other} size="0.875rem" />
            </span>
            <span className="rk-mention-name">{row.display}</span>
            {row.meta && <span className="rk-mention-meta">{row.meta}</span>}
          </button>
        ))
      )}
    </div>
  )

  return { open, list, onKeyDown, fieldProps, track }
}
