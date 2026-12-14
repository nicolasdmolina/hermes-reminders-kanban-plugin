// What a Needs you card waits on, in one line, and since when (#157). Pure: no host imports.
// The start is the owner's `waiting_since` (attention-contract.md); nothing here estimates one.

import { inlineSpans, markdownBlocks } from './markdown-lite.js'
import { HELD, heldReason, SOURCE_WAIT } from './reconciliation.js'

// Why a failed attempt or a paused task waits, in one line. A held reminder and a Reminders wait
// use their own lines (reconciliation.js).
export const REASONS = {
  failed: 'The last attempt ended without a result.',
  timed_out: 'The last attempt ran out of time.',
  paused: 'Hermes paused this task.'
}
export const PAUSED_WHY = {
  instructions_changed: 'The title or notes changed in Reminders.',
  source_ineligible: "This reminder changed in Reminders, so Hermes can't continue it.",
  source_unavailable: SOURCE_WAIT.line
}

// A block's lines of text, in reading order: a list's items with the lists under them, a table's cells.
const lines = block =>
  block.items?.flatMap(item => (typeof item === 'string' ? [item] : lines(item))) ?? (block.type === 'table' ? [block.head, ...block.rows].flat() : [block.text])

/** Markdown as one plain line: marks dropped, lines and blocks joined by spaces. */
export function plainLine(text) {
  const parts = []
  for (const block of markdownBlocks(text)) {
    for (const line of lines(block)) {
      parts.push(block.type === 'pre' ? line : inlineSpans(line).map(span => span.text ?? span.code ?? span.label).join(''))
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

/** A result's event holds only its first 400 characters (execution/board.py), and that cut can
 *  fall inside a link or a table row. The task's latest summary is the whole text when it starts
 *  with them: `cut` as that whole text, else as it is. */
export const whole = (cut, full) => (cut && typeof full === 'string' && full.startsWith(cut) ? full : (cut ?? full))
// The most a card's line holds: it shows two lines of it.
const LINE_LIMIT = 400

// The run that ended last; scheduling can append a synthetic record after it.
const lastRun = live => (live?.history?.runs ?? []).filter(run => run?.outcome !== 'scheduled').at(-1) ?? null

const ACCOUNT = new Set(['fund_account', 'repair_access'])

const said = (live, kind, field) => (live?.attention?.kind === kind ? live.attention.payload?.[field] : null)

function reason(state, row, live) {
  // Paused whatever its next step: Resume, a check first, or the reminder itself.
  if (state.status === 'paused') return HELD[heldReason(row)]?.line ?? PAUSED_WHY[row?.guard?.reason] ?? REASONS.paused
  if (state.action === 'reply') return said(live, 'question', 'reason') ?? (lastRun(live)?.outcome === 'blocked' ? lastRun(live).summary : null)
  if (state.action === 'review') return whole(said(live, 'result', 'summary'), live?.history?.summary)
  if (state.acceptRefused) return state.acceptRefused.reason
  // An empty balance or a broken sign-in: what Hermes waits for, as the dialog says it.
  if (ACCOUNT.has(state.recovery?.action)) return state.recovery.line?.text
  // A failed attempt (or a requeued task carrying one) asks for a check first, then a retry:
  // the same reason either way.
  if (state.status === 'failed' || state.recovery) return lastRun(live)?.outcome === 'timed_out' ? REASONS.timed_out : REASONS.failed
  return null
}

const time = value => {
  const at = Date.parse(value ?? '')
  return Number.isFinite(at) ? at : null
}

/**
 * For a card in Needs you: { waitingText, waitingSince }. waitingText is the question Hermes asked,
 * the result's summary, or the one-line reason for a retry or a pause, as plain text (null for any
 * other need). waitingSince is when it started waiting, in epoch ms, from the live read when there
 * is one, else the row; null when the owner recorded none. Both null outside Needs you.
 * state: agentState's answer; row: the delegation row; live: its GET /attention task.
 */
export function waitingOn(state, row, live = null) {
  if (state?.column !== 'Needs you') return { waitingText: null, waitingSince: null }
  // Flattened first and cut after, so the cut never lands inside a mark.
  const text = plainLine(reason(state, row, live) ?? '').slice(0, LINE_LIMIT)
  return { waitingText: text || null, waitingSince: time(live && 'waiting_since' in live ? live.waiting_since : row?.waiting_since) }
}

/** A feed task's wait start in epoch ms, or null. */
export const feedSince = task => time(task?.waiting_since)

/** A saved hold's start (`held_since`, on every row the owner answers, ticks too) in epoch ms, or null. */
export const holdSince = row => time(row?.held_since)

/**
 * How long it has waited, in the host's age words: formatAgo(since, labels, now) from the SDK.
 * Under a minute reads labels.ageNow: the shared clock ticks every few seconds, so a count of
 * seconds would jump. null when the start is unknown.
 */
export function waitLabel(since, now, formatAgo, labels) {
  if (!Number.isFinite(since)) return null
  return now - since < 60_000 ? labels.ageNow : formatAgo(since, labels, now)
}
