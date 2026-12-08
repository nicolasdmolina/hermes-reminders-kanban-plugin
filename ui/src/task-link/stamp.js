// Message times in the conversation: "3:27 PM", "Yesterday, 3:27 PM", "Sep 28, 3:27 PM".
const CLOCK = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const DAY_CLOCK = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
export const FULL = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short' })

/** Epoch seconds as a short label, or null. */
export function stamp(seconds) {
  if (!seconds) return null
  const date = new Date(seconds * 1000)
  const yesterday = new Date()
  yesterday.setDate(yesterday.getDate() - 1)
  if (date.toDateString() === new Date().toDateString()) return CLOCK.format(date)
  if (date.toDateString() === yesterday.toDateString()) return `Yesterday, ${CLOCK.format(date)}`
  return DAY_CLOCK.format(date)
}
