// Board: five columns of reminder cards. Cards are buttons, so Tab and Enter work
// everywhere; the page's keys (ui/src/keyboard/, lib/keys.js) walk the cards through `nav`, and
// Option+Left/Right moves a card between columns (the drag equivalent). Drag, moves and reasons
// come from `editor` (ui/src/editor/); without it the board is read-only. Done folds into a rail
// that still takes drops and Option+Right moves (lib/preferences.js). Title search (lib/search.js) is
// the page's: it hands over the narrowed columns. A snoozed Needs you card waits in the Snoozed group
// at the column's foot (ui/src/snooze/); the page takes it out of the columns before the search.
import { Button, Codicon, Tip } from '@hermes/plugin-sdk'
import { useLayoutEffect, useRef, useState } from 'react'

import { usePreferences } from '../api/preferences.js'
import { AgentModel, AgentStatus } from '../delegation/Agent.jsx'
import { WaitTime } from '../delegation/WaitTime.jsx'
import { CardNotice } from '../editor/Editor.jsx'

import { cardMeta } from '../lib/card-meta.js'
import { arrivals, groupCards, placesOf, splitTitle } from '../lib/cards.js'
import { boardTabStop } from '../lib/focus.js'
import { ariaShortcut } from '../lib/keys.js'
import { columnCount } from '../lib/layout.js'
import { canFold, isFolded } from '../lib/preferences.js'
import { dimmed } from '../lib/spotlight.js'
import { SnoozedGroup } from '../snooze/SnoozedGroup.jsx'
import { CardSnooze, WokeMark } from '../snooze/SnoozeMenu.jsx'
import { defineStyles } from '../styles.js'
import { TaskLinkMark } from '../task-link/TaskLinkMark.jsx'
import { ListDot } from '../theme/ListDot.jsx'
import css from './board.css'

defineStyles(css)

export function Board({ arranged, cards, columns, complete = true, editor, filtered = false, lists, nav, onOpen, onToggleDone, search = null, snoozed = null, snoozes = null, spotlight = null }) {
  const ref = useRef(null)
  const now = new Date()
  // `arranged` is the View's answer (ui/src/views/): visible cards in display order, Done's
  // 7-day window with its full total, and the unfiltered Needs you count. Without one the
  // board shows every card in response order. `search` is the page's title search: those columns
  // narrowed (each says how many cards it took out, `hidden`), whether text is in, and `onClear`.
  const groups = search?.groups ?? arranged?.groups ?? groupCards(columns, cards)
  const done = arranged?.done ?? null
  const searching = Boolean(search?.active)
  const countOf = group => columnCount(group, arranged, searching)
  const showList = (lists?.length ?? 0) > 1
  // One Tab stop for the whole board: the card focus was last on, else the first card. Arrow
  // keys move between cards from there, so Tab goes past the board instead of through every card.
  const [lastFocused, setLastFocused] = useState(null)
  const [preferences, setPreference] = usePreferences()
  const folded = name => isFolded(preferences, name)
  // A board with no reminders at all says so once, in the notice above it, not five more times in
  // the lanes. (One whose only reminders are old completions still labels its empty lanes.)
  const tabStop = boardTabStop(groups, lastFocused, folded)
  const drag = editor?.drag.state
  const railOf = name => ref.current?.querySelector(`[data-rk-column="${CSS.escape(name)}"] [data-rk-rail]`) ?? null

  // Back from the list, no card slides from where its row was.
  useLayoutEffect(() => editor?.motion.forget(), [])
  // Slides, drop landings and focus queued by moves play once the new layout exists. A card that
  // went into a folded column has no tile to land on or focus: its rail stands in.
  useLayoutEffect(() =>
    editor?.motion.flush(id => {
      const name = groups.find(group => group.cards.some(card => card.id === id))?.name
      return name && folded(name) ? railOf(name) : null
    })
  )

  // A card landing in a folded column bumps the rail's count, the only sign of it on screen.
  const places = useRef(null)
  useLayoutEffect(() => {
    const before = places.current
    places.current = placesOf(groups)
    if (!before) return
    for (const group of groups) {
      const count = folded(group.name) && arrivals(before, groups, group.name).length ? railOf(group.name)?.querySelector('.rk-column-count') : null
      if (!count) continue
      delete count.dataset.landed
      void count.offsetWidth
      count.dataset.landed = ''
    }
  })

  // Folding swaps the pressed control for its twin (the header button, the rail): focus follows.
  const foldFocus = useRef(null)
  const setFolded = (name, fold) => {
    foldFocus.current = { name, fold }
    setPreference({ type: fold ? 'fold' : 'unfold', column: name })
  }
  useLayoutEffect(() => {
    const pending = foldFocus.current
    if (!pending) return
    foldFocus.current = null
    const active = document.activeElement
    if (active?.isConnected && active !== document.body) return
    ;(pending.fold ? railOf(pending.name) : ref.current?.querySelector(`[data-rk-column="${CSS.escape(pending.name)}"] .rk-fold`))?.focus()
  })

  // Show all has two homes (beside the empty-lane line, and at the lane's foot). When the answer
  // swaps one for the other, keyboard focus follows to the new one instead of falling to the page.
  const doneToggled = useRef(null)
  const toggleDone = () => {
    doneToggled.current = { all: Boolean(done?.all) }
    onToggleDone()
  }
  useLayoutEffect(() => {
    // Only once, when the answer lands: after that, focus is the user's to move.
    if (!doneToggled.current || doneToggled.current.all === Boolean(done?.all)) return
    doneToggled.current = null
    const active = document.activeElement
    if (active?.isConnected && active !== document.body) return
    const lane = ref.current?.querySelector('[data-rk-column="Done"]')
    ;(lane?.querySelector('.rk-show-all') ?? lane?.querySelector('[data-rk-card]'))?.focus()
  })

  const emptyLine = group => emptyText(group, { arranged, cards, complete, filtered, search, snoozed })

  // The page's keys see the board as columns of stops: a card's tile, or a folded column's rail.
  useLayoutEffect(() => {
    if (!nav) return
    const cardAt = (col, row) => ref.current?.querySelector(`[data-rk-card][data-col="${col}"][data-row="${row}"]`) ?? null
    nav.current = {
      // A folded column counts what its rail says: Done's rail totals older completions too.
      layout: groups.map(group => (folded(group.name) ? { size: countOf(group), folded: true } : { size: group.cards.length, folded: false })),
      from: element => {
        const stop = element?.closest?.('[data-rk-card], [data-rk-rail]')
        if (!stop || !ref.current?.contains(stop)) return null
        const col = Number(stop.dataset.col)
        return stop.hasAttribute('data-rk-rail') ? { col, rail: true } : { col, row: Number(stop.dataset.row) }
      },
      at: stop => (!stop ? null : stop.rail ? railOf(groups[stop.col].name) : cardAt(stop.col, stop.row)),
      entry: () => (tabStop ? (ref.current?.querySelector(`[data-card-id="${CSS.escape(tabStop)}"]`) ?? null) : null)
    }
    return () => {
      nav.current = null
    }
  })

  return (
    <div
      aria-label="Reminders board"
      className="rk-board"
      onFocus={event => {
        const id = event.target.closest?.('[data-rk-card]')?.dataset.cardId
        if (id) setLastFocused(id)
      }}
      ref={ref}
      role="group"
    >
      {groups.map((group, col) => {
        const over = drag?.over === group.name && group.name !== cards.find(card => card.id === drag.cardId)?.column
        const refused = over && drag.verdict?.refused ? drag.verdict.reason : null
        const reason = refused && (
          <div className="rk-drop-reason" role="status">
            <Codicon name="circle-slash" size="0.7rem" />
            <span>{refused}</span>
          </div>
        )
        if (folded(group.name)) {
          return (
            <section
              aria-label={`${group.name}, ${countOf(group)}`}
              className="rk-column"
              data-drop={over ? (refused ? 'refused' : 'ok') : undefined}
              data-folded=""
              data-rk-column={group.name}
              key={group.name}
            >
              <FoldedRail col={col} count={countOf(group)} name={group.name} onUnfold={() => setFolded(group.name, false)} />
              {reason}
            </section>
          )
        }
        return (
          <section
            aria-label={`${group.name}, ${countOf(group)}`}
            className="rk-column"
            data-drop={over ? (refused ? 'refused' : 'ok') : undefined}
            data-rk-column={group.name}
            key={group.name}
          >
            <header className="rk-column-header">
              <span className="rk-column-name">{group.name}</span>
              <span className="rk-column-count">{countOf(group)}</span>
              {canFold(group.name) && (
                <Tip label={`Fold ${group.name}`}>
                  <Button aria-expanded="true" aria-label={`Fold ${group.name}`} className="rk-fold" onClick={() => setFolded(group.name, true)} size="icon-xs" variant="ghost">
                    <Codicon name="chevron-right" size="0.8rem" />
                  </Button>
                </Tip>
              )}
            </header>
            {reason}
            <div className="rk-column-body">
              {group.cards.length === 0 ? (
                <div className="rk-column-empty">
                  {emptyLine(group)}
                  {/* Nothing in the window (or no match in all of Done): the window toggle sits with the line that says so, not at the lane's foot. */}
                  {group.name === 'Done' && (done?.hidden > 0 || (done?.all && group.hidden > 0)) && (
                    <Button className="rk-show-all rk-show-all-inline" onClick={toggleDone} size="inline" variant="link">
                      {done.all ? 'Show the last 7 days' : searching ? 'Show all' : `Show all ${done.total}`}
                    </Button>
                  )}
                </div>
              ) : (
                group.cards.map((card, row) => (
                  <Card
                    card={card}
                    col={col}
                    dim={dimmed(card, spotlight)}
                    dragging={drag?.cardId === card.id}
                    editor={editor}
                    key={card.id}
                    now={now}
                    onOpen={onOpen}
                    row={row}
                    showList={showList}
                    snoozes={snoozes}
                    tabStop={card.id === tabStop}
                  />
                ))
              )}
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
            </div>
            {group.name === 'Needs you' && group.cards.length > 0 && group.hidden > 0 && (
              <div className="rk-search-hidden">
                <SearchHidden count={group.hidden} more onShow={search?.onClear} />
              </div>
            )}
            {/* The way back to the 7-day window only when there is something it would hide or show. */}
            {group.name === 'Done' && done && group.cards.length > 0 && (done.hidden > 0 || done.all) && (
              <Button className="rk-show-all" onClick={toggleDone} size="inline" variant="link">
                {done.all ? 'Show the last 7 days' : searching ? 'Show all' : `Show all ${done.total}`}
              </Button>
            )}
          </section>
        )
      })}
    </div>
  )
}

/** What an empty column (or list section) says. One the search emptied says so first; Needs you
 *  with the way back. A board with no reminders at all says so once, in the notice above it. */
export function emptyText(group, { arranged, cards, complete = true, filtered, search, snoozed }) {
  const done = arranged?.done
  if (group.name === 'Needs you' && group.hidden > 0) return <SearchHidden count={group.hidden} onShow={search?.onClear} />
  if (group.name === 'Needs you' && arranged?.needsYou.hidden) return `${arranged.needsYou.hidden} hidden by this view`
  if (group.name === 'Needs you' && snoozed?.length) return 'All snoozed'
  // A board missing a list can't say a lane is empty: the notice above names the list.
  if (!complete) return null
  if (group.hidden > 0) return group.name === 'Done' && done?.hidden > 0 ? 'No matches in the last 7 days' : 'No matches'
  // Done counts its older completions too: an empty window says that, not "No reminders".
  if (group.name === 'Done' && done?.hidden > 0) return 'None in the last 7 days'
  if (filtered) return 'None in this view'
  return cards.length ? 'No reminders' : null
}

/** Needs you cards the title search hid, and the way to show them: clearing the search. */
export function SearchHidden({ count, more = false, onShow }) {
  return (
    <>
      <span>
        {count} {more ? 'more ' : ''}hidden by search
      </span>
      {onShow && (
        <Button className="rk-show-all rk-show-all-inline" onClick={onShow} size="inline" variant="link">
          Show {count === 1 ? 'it' : 'them'}
        </Button>
      )}
    </>
  )
}

/** A folded column: its name and total, standing upright. It takes drops like the open column (the
 *  section around it keeps `data-rk-column`), and a click unfolds it. While the board's first
 *  answer is still out it has no count and no `onUnfold`, and stays inert. */
export function FoldedRail({ col, count, name, onUnfold }) {
  const counted = count !== undefined && count !== null
  return (
    <Tip label={`Unfold ${name}`}>
      <button
        aria-expanded="false"
        aria-label={counted ? `${name}, ${count}` : name}
        className="rk-rail"
        data-col={col}
        data-rk-rail=""
        disabled={!onUnfold}
        onClick={onUnfold}
        type="button"
      >
        <Codicon className="rk-rail-chevron" name="chevron-left" size="0.8rem" />
        {counted && (
          <span className="rk-column-count" onAnimationEnd={event => delete event.currentTarget.dataset.landed}>
            {count}
          </span>
        )}
        <span className="rk-rail-name">{name}</span>
      </button>
    </Tip>
  )
}

/** The Option+arrow moves a card or row answers to: agent work moves only where ticket 13 allows
 *  (a result to Done); the rest snap back with a reason. None on a read-only board. */
export function moveShortcuts(card, editor) {
  if (!editor) return undefined
  if (card.owner !== 'agent') return `${ariaShortcut('card.moveLeft')} ${ariaShortcut('card.moveRight')}`
  return card.agent?.status === 'result' ? ariaShortcut('card.moveRight') : undefined
}

function Card({ card, col, dim, dragging, editor, now, onOpen, row, showList, snoozes, tabStop }) {
  const { text } = splitTitle(card.source.title)
  const { agent, completed, done, doneOccurrence, due, running, status, waiting } = cardMeta(card, now)
  const pending = Boolean(editor?.pending[card.id])
  const notice = editor?.notices[card.id]

  const button = (
    <button
      aria-busy={pending || undefined}
      aria-describedby={notice ? `rk-notice-${card.id}` : undefined}
      aria-keyshortcuts={moveShortcuts(card, editor)}
      className="rk-card"
      data-card-id={card.id}
      data-col={col}
      data-dimmed={dim || undefined}
      data-done={done}
      data-dragging={dragging || undefined}
      data-just-created={editor?.created === card.id || undefined}
      data-pending={pending || undefined}
      data-rk-card=""
      data-row={row}
      onClick={() => onOpen(card.id)}
      onPointerDown={editor ? event => editor.drag.onPointerDown(card, event) : undefined}
      tabIndex={tabStop ? 0 : -1}
      type="button"
    >
      {/* Running work wears Hermes's own running ring, as a working chat does in its sidebar. */}
      {running && <span aria-hidden className="arc-border arc-row" style={{ '--arc-radius': '0.625rem' }} />}
      <span className="rk-card-title" dir="auto">{text}</span>
      {waiting?.text && (
        <span className="rk-card-asks" dir="auto">
          {waiting.text}
        </span>
      )}
      <span className="rk-card-meta">
        {done ? (
          <>
            <span aria-label="Completed" className="rk-done-mark" role="img">
              <Codicon name="check" size="0.625rem" />
            </span>
            {completed && <span>{completed}</span>}
            {doneOccurrence && <span className="rk-due">{doneOccurrence}</span>}
            {/* A task Hermes finished on a model picked for it still says which. */}
            <AgentModel agent={status} />
          </>
        ) : (
          <>
            {/* Yours is the default; only agent work carries a mark. */}
            {agent ? (
              <span aria-label="Agent task" className="rk-owner" data-owner="agent" role="img">
                <Codicon name="hubot" size="0.75rem" />
              </span>
            ) : (
              <span className="rk-sr">Your reminder. </span>
            )}
            <AgentStatus agent={status} />
            {waiting && <WaitTime className="rk-card-wait" since={waiting.since} />}
            <WokeMark card={card} snoozes={snoozes} />
            {card.notPicked && <span className="rk-due">List not picked</span>}
            {due && (
              <span className="rk-due" data-tone={due.overdue ? 'overdue' : undefined}>
                {due.overdue && <span className="rk-sr">Overdue. </span>}
                {due.text}
              </span>
            )}
          </>
        )}
        <TaskLinkMark card={card} source={card.source} />
        {showList && (
          <span className="rk-meta-end">
            <ListDot token={card.listDot} />
            {card.source.calendarTitle}
          </span>
        )}
        {pending && <Codicon aria-label="Saving" className="rk-card-spinner" name="loading" size="0.7rem" spinning />}
      </span>
    </button>
  )
  if (!editor && !snoozes?.targetOf(card)) return button
  return (
    <div className="rk-card-slot">
      {button}
      <CardSnooze card={card} snoozes={snoozes} tabStop={tabStop} title={text} />
      {notice && (
        <div id={`rk-notice-${card.id}`}>
          <CardNotice cardId={card.id} editor={editor} notice={notice} onOpenCard={onOpen} />
        </div>
      )}
    </div>
  )
}
