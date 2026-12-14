// List: the board's columns as sections, one row per reminder (ADR 006). It lays out the same
// arranged columns as the board, with the same counts and the same order inside each
// (lib/layout.js), Needs you first. A row says what its card says and opens the same dialog. There
// is no drag: moves go through the dialog and the page's keys, which walk rows the way they walk
// cards (lib/keys.js `nextListFocus`). Any section collapses; which ones is a display preference
// (lib/preferences.js), and Done starts collapsed. The board's Done fold does not reach the list.
// Snoozed Needs you cards wait in the board's Snoozed group, at the foot of the Needs you section.
import { Button, Codicon, DisclosureCaret } from '@hermes/plugin-sdk'
import { useLayoutEffect, useRef, useState } from 'react'

import { usePreferences } from '../api/preferences.js'
import { emptyText, moveShortcuts, SearchHidden } from '../board/Board.jsx'
import { AgentModel, AgentStatus } from '../delegation/Agent.jsx'
import { WaitTime } from '../delegation/WaitTime.jsx'
import { CardNotice } from '../editor/Editor.jsx'
import { cardMeta } from '../lib/card-meta.js'
import { groupCards, splitTitle } from '../lib/cards.js'
import { boardTabStop } from '../lib/focus.js'
import { nextListFocus } from '../lib/keys.js'
import { columnCount, listSections } from '../lib/layout.js'
import { isCollapsed } from '../lib/preferences.js'
import { dimmed } from '../lib/spotlight.js'
import { SnoozedGroup } from '../snooze/SnoozedGroup.jsx'
import { CardSnooze, WokeMark } from '../snooze/SnoozeMenu.jsx'
import { defineStyles } from '../styles.js'
import { TaskLinkMark } from '../task-link/TaskLinkMark.jsx'
import { ListDot } from '../theme/ListDot.jsx'
import css from './list.css'

defineStyles(css)

/** Takes what the board takes (board/Board.jsx); `nav` gets the list's stops for the page's keys. */
export function List({ arranged, cards, columns, complete = true, editor, filtered = false, lists, nav, onOpen, onToggleDone, search = null, snoozed = null, snoozes = null, spotlight = null }) {
  const ref = useRef(null)
  const now = new Date()
  const sections = listSections(search?.groups ?? arranged?.groups ?? groupCards(columns, cards))
  const done = arranged?.done ?? null
  const searching = Boolean(search?.active)
  const countOf = group => columnCount(group, arranged, searching)
  const showList = (lists?.length ?? 0) > 1
  const [preferences, setPreference] = usePreferences()
  const collapsed = name => isCollapsed(preferences, name)
  // One Tab stop for the whole list, as on the board: the row focus was last on, else the first row.
  const [lastFocused, setLastFocused] = useState(null)
  const tabStop = boardTabStop(sections, lastFocused, collapsed)
  const headOf = name => ref.current?.querySelector(`[data-rk-column="${CSS.escape(name)}"] .rk-list-head`) ?? null

  // Coming from the board, no row slides from where its card was.
  useLayoutEffect(() => editor?.motion.forget(), [])
  // Focus queued by a move plays once the new rows exist. A row that went into a collapsed section
  // has nowhere to land: the section's header stands in.
  useLayoutEffect(() =>
    editor?.motion.flush(id => {
      const name = sections.find(group => group.cards.some(card => card.id === id))?.name
      return name && collapsed(name) ? headOf(name) : null
    })
  )

  // Show all and Show the last 7 days swap places under Done: keyboard focus follows, once.
  const doneToggled = useRef(null)
  const toggleDone = () => {
    doneToggled.current = { all: Boolean(done?.all) }
    onToggleDone()
  }
  useLayoutEffect(() => {
    if (!doneToggled.current || doneToggled.current.all === Boolean(done?.all)) return
    doneToggled.current = null
    const active = document.activeElement
    if (active?.isConnected && active !== document.body) return
    const section = ref.current?.querySelector('[data-rk-column="Done"]')
    ;(section?.querySelector('.rk-show-all') ?? section?.querySelector('[data-rk-card]') ?? headOf('Done'))?.focus()
  })

  // The page's keys see the list as sections of stops: a row, or a collapsed section's header.
  useLayoutEffect(() => {
    if (!nav) return
    const rowAt = (col, row) => ref.current?.querySelector(`[data-rk-card][data-col="${col}"][data-row="${row}"]`) ?? null
    nav.current = {
      layout: sections.map(group => (collapsed(group.name) ? { size: countOf(group), folded: true } : { size: group.cards.length, folded: false })),
      from: element => {
        const stop = element?.closest?.('[data-rk-card], .rk-list-head')
        if (!stop || !ref.current?.contains(stop)) return null
        const col = Number(stop.dataset.col)
        if (stop.hasAttribute('data-rk-rail')) return { col, rail: true }
        return stop.hasAttribute('data-rk-card') ? { col, row: Number(stop.dataset.row) } : { col, head: true }
      },
      at: stop => (!stop ? null : stop.rail ? headOf(sections[stop.col].name) : rowAt(stop.col, stop.row)),
      entry: () => (tabStop ? (ref.current?.querySelector(`[data-card-id="${CSS.escape(tabStop)}"]`) ?? null) : null),
      next: nextListFocus
    }
    return () => {
      nav.current = null
    }
  })

  const toggle = (name, collapse) => setPreference({ type: collapse ? 'collapse' : 'expand', section: name })

  return (
    <div
      aria-label="Reminders list"
      className="rk-list"
      onFocus={event => {
        const id = event.target.closest?.('[data-rk-card]')?.dataset.cardId
        if (id) setLastFocused(id)
      }}
      ref={ref}
      role="group"
    >
      {sections.map((group, col) => {
        const shut = collapsed(group.name)
        const empty = group.cards.length === 0 ? emptyText(group, { arranged, cards, complete, filtered, search, snoozed }) : null
        // The way between Done's 7-day window and all of it, where the board offers it.
        const showAll = group.name === 'Done' && done && (done.hidden > 0 || (done.all && (group.cards.length > 0 || group.hidden > 0)))
        return (
          <section aria-label={`${group.name}, ${countOf(group)}`} className="rk-list-section" data-collapsed={shut || undefined} data-rk-column={group.name} key={group.name}>
            {/* A collapsed section's header stands for its rows, as the folded rail does on the board. */}
            <button aria-expanded={!shut} className="rk-list-head" data-col={col} data-rk-head="" data-rk-rail={shut ? '' : undefined} onClick={() => toggle(group.name, !shut)} type="button">
              <DisclosureCaret className="rk-list-caret" open={!shut} />
              <span className="rk-column-name">{group.name}</span>
              <span className="rk-column-count">{countOf(group)}</span>
            </button>
            {/* Collapsed, Needs you still says what the search hides; showing them opens it. */}
            {shut && group.name === 'Needs you' && group.hidden > 0 && (
              <div className="rk-search-hidden">
                <SearchHidden
                  count={group.hidden}
                  onShow={
                    search?.onClear &&
                    (() => {
                      toggle(group.name, false)
                      search.onClear()
                    })
                  }
                />
              </div>
            )}
            {!shut && (
              <div className="rk-list-rows">
                {empty && <div className="rk-list-empty">{empty}</div>}
                {group.cards.map((card, row) => (
                  <Row
                    card={card}
                    col={col}
                    dim={dimmed(card, spotlight)}
                    editor={editor}
                    key={card.id}
                    now={now}
                    onOpen={onOpen}
                    row={row}
                    showList={showList}
                    snoozes={snoozes}
                    tabStop={card.id === tabStop}
                  />
                ))}
                {group.name === 'Needs you' && snoozed && (
                  <SnoozedGroup
                    entries={snoozed}
                    now={snoozes.now}
                    onOpen={onOpen}
                    onWake={snoozes.wakeCard}
                    snoozedHere={snoozes.snoozedHere}
                    spotlight={spotlight}
                  />
                )}
                {group.name === 'Needs you' && group.cards.length > 0 && group.hidden > 0 && (
                  <div className="rk-search-hidden">
                    <SearchHidden count={group.hidden} more onShow={search?.onClear} />
                  </div>
                )}
                {showAll && (
                  <Button className="rk-show-all" onClick={toggleDone} size="inline" variant="link">
                    {done.all ? 'Show the last 7 days' : searching ? 'Show all' : `Show all ${done.total}`}
                  </Button>
                )}
              </div>
            )}
          </section>
        )
      })}
    </div>
  )
}

/** The sections while the first View answer is out, as the board shows its bare lanes: rows land in them. */
export function ListPending({ columns }) {
  const [preferences] = usePreferences()
  return (
    <div aria-busy="true" aria-label="Reminders list" className="rk-list" role="group">
      {listSections(columns.map(name => ({ name, cards: [] }))).map(({ name }) => (
        <section className="rk-list-section" key={name}>
          <div className="rk-list-head">
            <DisclosureCaret className="rk-list-caret" open={!isCollapsed(preferences, name)} />
            <span className="rk-column-name">{name}</span>
          </div>
        </section>
      ))}
    </div>
  )
}

/** One reminder: what its card would say, on one line (two in a narrow page). A Needs you row adds
 *  what it waits on under its title, cut to one line (two in a narrow page). */
function Row({ card, col, dim, editor, now, onOpen, row, showList, snoozes, tabStop }) {
  const { text } = splitTitle(card.source.title)
  const { agent, completed, done, doneOccurrence, due, running, status, waiting } = cardMeta(card, now)
  const pending = Boolean(editor?.pending[card.id])
  const notice = editor?.notices[card.id]

  return (
    <div className="rk-card-slot rk-row-slot">
      <button
        aria-busy={pending || undefined}
        aria-describedby={notice ? `rk-notice-${card.id}` : undefined}
        aria-keyshortcuts={moveShortcuts(card, editor)}
        className="rk-row"
        data-card-id={card.id}
        data-col={col}
        data-dimmed={dim || undefined}
        data-done={done}
        data-pending={pending || undefined}
        data-rk-card=""
        data-row={row}
        onClick={() => onOpen(card.id)}
        tabIndex={tabStop ? 0 : -1}
        type="button"
      >
        {running && <span aria-hidden className="arc-border arc-row" style={{ '--arc-radius': '0.5rem' }} />}
        <span className="rk-row-mark">
          {done ? (
            <span aria-label="Completed" className="rk-done-mark" role="img">
              <Codicon name="check" size="0.625rem" />
            </span>
          ) : agent ? (
            <span aria-label="Agent task" className="rk-owner" data-owner="agent" role="img">
              <Codicon name="hubot" size="0.75rem" />
            </span>
          ) : (
            <span className="rk-sr">Your reminder. </span>
          )}
        </span>
        <span className="rk-row-title" dir="auto">
          {text}
        </span>
        {waiting?.text && (
          <span className="rk-row-asks" dir="auto">
            {waiting.text}
          </span>
        )}
        <span className="rk-row-meta">
          {done ? (
            <>
              {completed && <span>{completed}</span>}
              {doneOccurrence && <span>{doneOccurrence}</span>}
              <AgentModel agent={status} />
            </>
          ) : (
            <>
              <AgentStatus agent={status} />
              {waiting && <WaitTime className="rk-row-wait" since={waiting.since} />}
              <WokeMark card={card} snoozes={snoozes} />
              {card.notPicked && <span>List not picked</span>}
              {due && (
                <span className="rk-row-due" data-tone={due.overdue ? 'overdue' : undefined}>
                  {due.overdue && <span className="rk-sr">Overdue. </span>}
                  {due.text}
                </span>
              )}
            </>
          )}
          <TaskLinkMark card={card} source={card.source} />
          {pending && <Codicon aria-label="Saving" className="rk-card-spinner" name="loading" size="0.7rem" spinning />}
        </span>
        {/* The name drops in a narrow page; the dot stays and the name is still read out. */}
        {showList && (
          <span className="rk-row-list">
            <ListDot token={card.listDot} />
            <span className="rk-row-list-name">{card.source.calendarTitle}</span>
          </span>
        )}
      </button>
      <CardSnooze card={card} snoozes={snoozes} tabStop={tabStop} title={text} />
      {notice && (
        <div id={`rk-notice-${card.id}`}>
          <CardNotice cardId={card.id} editor={editor} notice={notice} onOpenCard={onOpen} />
        </div>
      )}
    </div>
  )
}
