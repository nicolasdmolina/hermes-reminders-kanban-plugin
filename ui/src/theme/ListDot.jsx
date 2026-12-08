// A list's color beside its name: on cards and in the task dialog's list pill. Decorative, since
// the name is always shown with it.
import { defineStyles } from '../styles.js'
import css from './list-dot.css'

defineStyles(css)

/** token: a --rk-list-* name from listColorToken() (list-color.js). */
export function ListDot({ token }) {
  return <span aria-hidden className="rk-list-dot" style={{ background: `var(${token})` }} />
}
