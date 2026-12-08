// Which selected lists the board on screen is missing. Pure: no host imports.
//
// The board reads every selected list in one helper call (reminders_kanban/api/preview-contract.md),
// so a failed read leaves all of them on an earlier read, and a list that is gone is the one
// absent from `lists`. One answer feeds every place that needs it: the page notice names
// `missingLists`, and while `complete` is false neither an empty column nor the View
// (lib/views.js `filteredEmpty`) says nothing is there.
import { NOTICES } from './state.js'

/**
 * view: deriveView's board answer ({ envelope, notice }).
 * knownLists: lists seen earlier (the saved setup's, earlier reads'). They still name a list the
 * latest read no longer returns, so a gone list can be named.
 * Returns { missingLists: [names], complete }.
 */
export function boardCoverage(view, knownLists = []) {
  const notice = view?.notice
  // No notice is a current read. "checking" is this visit's first read, still running: the
  // saved board under it is not a failure, and blanking its lanes would flash on every open.
  if (!notice || notice.kind === 'checking') return { missingLists: [], complete: true }
  const envelope = view.envelope
  const ids = envelope?.setup?.selected_list_ids ?? []
  const current = envelope?.lists ?? []
  const missing = notice.kind === 'list_unavailable' ? ids.filter(id => !current.some(list => list.id === id)) : ids
  const titles = new Map([...knownLists, ...current].map(list => [list.id, list.title]))
  const missingLists = missing.map(id => titles.get(id)).filter(Boolean)
  return { missingLists, complete: false }
}

// Read failures name the lists they left out; the rest name their cause, which is not a list.
const NAMED = {
  refresh_failed: "Couldn't load {lists}. Showing reminders from {time}.",
  list_unavailable: "Couldn't find {lists}. Showing reminders from {time}."
}

/** The board notice's line for `notice`, naming `coverage.missingLists` when the failure was a list's.
 *  The time never breaks across lines: a narrow notice would leave "PM." alone on the last one. */
export function noticeText(notice, coverage, time) {
  const named = NAMED[notice.kind] && coverage?.missingLists?.length ? NAMED[notice.kind] : null
  const text = named ?? NOTICES[notice.kind] ?? NOTICES.refresh_failed
  return text.replace('{time}', () => String(time).replace(/\s/g, '\u00a0')).replace('{lists}', () => coverage.missingLists.join(', '))
}

/** Whether the notice is a list read that failed, which offers Retry. */
export const isListFailure = notice => Boolean(NAMED[notice?.kind])
