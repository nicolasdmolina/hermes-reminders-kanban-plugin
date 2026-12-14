// `@hermes/plugin-sdk` for the browser dashboard bundle: only the primitives the task
// panel uses, as plain elements styled by dashboard.css with the dashboard's own tokens.
import { inlineSpans, markdownBlocks } from '../../lib/markdown-lite.js'
import { cloneElement, createContext, createElement as h, useContext, useEffect, useRef, useState } from './react.js'

const join = (...names) => names.filter(Boolean).join(' ')

export function Button({ className, size = 'default', variant = 'default', type = 'button', ...props }) {
  return h('button', { ...props, className: join('rk-btn', className), 'data-size': size, 'data-variant': variant, type })
}

export function Badge({ className, variant = 'default', ...props }) {
  return h('span', { ...props, className: join('rk-badge', className), 'data-variant': variant })
}

export function Textarea({ className, ...props }) {
  return h('textarea', { ...props, className: join('rk-input', className) })
}

// The dashboard ships no codicon font: the few icons the panel uses as inline SVG in the codicon
// shapes, drawn in currentColor; any other name renders nothing.
const ICONS = {
  'arrow-up': 'M8 2.6 3.2 7.4l.7.7L7.5 4.5V13.5h1V4.5l3.6 3.6.7-.7L8 2.6Z',
  'chevron-right': 'M5.7 13.7 5 13l5-5-5-5 .7-.7L11.4 8l-5.7 5.7Z',
  // The waiting messages above Message Hermes: a stack of sheets, and a speech bubble on each row.
  layers: 'M8 1.5 1.5 5 8 8.5 14.5 5 8 1.5Zm0 1.1L12.4 5 8 7.4 3.6 5 8 2.6ZM2.6 7.6l-1.1.6L8 11.7l6.5-3.5-1.1-.6L8 10.5 2.6 7.6Zm0 3-1.1.6L8 14.7l6.5-3.5-1.1-.6L8 13.5l-5.4-2.9Z',
  comment: 'M2 2.5h12V11H7.2L4 13.8V11H2V2.5Zm1 1V10h2v1.6L6.8 10H13V3.5H3Z',
  'arrow-down': 'M8 13.4 12.8 8.6l-.7-.7L8.5 11.5V2.5h-1v9L3.9 7.9l-.7.7L8 13.4Z',
  'chevron-down': 'M2.3 5.7 3 5l5 5 5-5 .7.7L8 11.4 2.3 5.7Z',
  close: 'm8 8.7 3.9 3.9.7-.7L8.7 8l3.9-3.9-.7-.7L8 7.3 4.1 3.4l-.7.7L7.3 8l-3.9 3.9.7.7L8 8.7Z',
  loading: 'M8 2a6 6 0 1 0 6 6h-1A5 5 0 1 1 8 3V2Z',
  check: 'M6.3 11.9 2.6 8.2l.7-.7 3 3 6.4-6.4.7.7-7.1 7.1Z',
  // A quick reply's Retry: a circular arrow.
  'debug-restart': 'M8 2.5a5.5 5.5 0 1 0 5.5 5.5h-1A4.5 4.5 0 1 1 8 3.5h2.3L9 4.8l.7.7L12.2 3 9.7.5 9 1.2l1.3 1.3H8Z',
  // The names the panel asks for, in simple 16px shapes: a clock, a ring, a slashed ring, a stop
  // square, pause bars, a calendar, a lock and a magnifier.
  clock: 'M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Zm0 1a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11Zm-.5 2h1v3.3l2.2 2.2-.7.7-2.5-2.5V4.5Z',
  'circle-large-outline': 'M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Zm0 1a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11Z',
  'circle-slash': 'M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Zm0 1a5.5 5.5 0 0 1 4.3 8.9L4.6 3.7A5.5 5.5 0 0 1 8 2.5ZM3.7 4.6l7.7 7.7A5.5 5.5 0 0 1 3.7 4.6Z',
  // The panel asks for the stop square by its codicon name.
  'debug-stop': 'M3.5 3.5h9v9h-9v-9Zm1 1v7h7v-7h-7Z',
  'debug-pause': 'M4.5 3h2v10h-2V3Zm5 0h2v10h-2V3Z',
  // The box's Steer (ticket 06).
  'debug-step-over':
    'M10 13a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM13.25 2a.75.75 0 0 0-.75.75v1.277A5.98 5.98 0 0 0 8 2a6.03 6.03 0 0 0-5.94 5.144.75.75 0 0 0 1.486.213A4.52 4.52 0 0 1 8 3.501c1.53 0 2.92.763 3.744 2H9.75a.75.75 0 0 0 0 1.5h3.5a.75.75 0 0 0 .75-.75v-3.5a.75.75 0 0 0-.75-.75Z',
  calendar: 'M2 3h12v11H2V3Zm1 3v7h10V6H3ZM4.5 1.5h1v2h-1v-2Zm6 0h1v2h-1v-2Z',
  lock: 'M5 7V5a3 3 0 0 1 6 0v2h1.5v7h-9V7H5Zm1 0h4V5a2 2 0 1 0-4 0v2Zm-1.5 1v5h7V8h-7Z',
  search: 'M7 2a5 5 0 1 0 3.1 8.9l3.2 3.2.7-.7-3.2-3.2A5 5 0 0 0 7 2Zm0 1a4 4 0 1 1 0 8 4 4 0 0 1 0-8Z',
  warning:
    'M7.56 1.5h.88l6.54 12.26-.44.74H1.46l-.44-.74L7.56 1.5ZM8 2.72 2.29 13.5h11.42L8 2.72ZM8.5 12v1h-1v-1h1Zm-1-1V6h1v5h-1Z',
  // The box's "+" and its file pills (ticket 07): a plus, a page, and a page with a picture.
  add: 'M7.5 2.5h1v5h5v1h-5v5h-1v-5h-5v-1h5v-5Z',
  file: 'M3 1h6.7L13 4.3V15H3V1Zm1 1v12h8V5H9V2H4Zm6 .7V4h1.3L10 2.7Z',
  'file-media': 'M3 1h6.7L13 4.3V15H3V1Zm1 1v12h8V5H9V2H4Zm6 .7V4h1.3L10 2.7ZM5 12.5l2-2.75 1.5 1.5L10 9.25l1 3.25H5Z',
  // The box's mic and its `@` list's kinds (ticket 10): a microphone, a page, a folder, a globe,
  // a branch, a plus and minus, a boxed plus and a diamond.
  mic: 'M8 1.5A2.5 2.5 0 0 0 5.5 4v4a2.5 2.5 0 0 0 5 0V4A2.5 2.5 0 0 0 8 1.5Zm0 1A1.5 1.5 0 0 1 9.5 4v4a1.5 1.5 0 0 1-3 0V4A1.5 1.5 0 0 1 8 2.5ZM3.5 7.5h1V8a3.5 3.5 0 0 0 7 0v-.5h1V8a4.5 4.5 0 0 1-4 4.47V14h2v1h-5v-1h2v-1.53A4.5 4.5 0 0 1 3.5 8v-.5Z',
  folder: 'M1.5 3h4.7l1.5 1.5h6.8v9h-13V3Zm1 1v8.5h11v-7H7.3L5.8 4H2.5Z',
  globe: 'M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Zm0 1a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11ZM2.6 7.5h10.8v1H2.6v-1Zm4.9-4.9h1v4.9h-1V2.6Zm0 5.9h1v4.9h-1V8.5Z',
  'git-branch': 'M4.5 1.5a1.5 1.5 0 0 1 .5 2.91v7.18a1.5 1.5 0 1 1-1 0V4.41A1.5 1.5 0 0 1 4.5 1.5Zm7 0a1.5 1.5 0 0 1 .5 2.91V6a3 3 0 0 1-3 3H5.5V8H9a2 2 0 0 0 2-2V4.41a1.5 1.5 0 0 1 .5-2.91Z',
  diff: 'M7.5 2h1v3h3v1h-3v3h-1V6h-3V5h3V2Zm-3 10h7v1h-7v-1Z',
  'diff-added': 'M2.5 2.5h11v11h-11v-11Zm1 1v9h9v-9h-9Zm4 1.5h1v2.5H11v1H8.5V11h-1V8.5H5v-1h2.5V5Z',
  'symbol-misc': 'M8 3 13 8 8 13 3 8 8 3Zm0 1.4L4.4 8 8 11.6 11.6 8 8 4.4Z'
}
const ALIASES = { watch: 'clock', 'debug-disconnect': 'circle-slash', remote: 'circle-slash', account: 'lock', extensions: 'warning', link: 'search', 'file-media': 'file', tools: 'symbol-misc' }
export function Codicon({ className, name, size = '1rem', spinning }) {
  const d = ICONS[name] ?? ICONS[ALIASES[name]]
  if (!d) return null
  return h(
    'svg',
    { 'aria-hidden': 'true', className: join('rk-dash-icon', className), 'data-spinning': spinning ? 'true' : undefined, fill: 'currentColor', style: { height: size, width: size }, viewBox: '0 0 16 16' },
    h('path', { d, fillRule: 'evenodd' })
  )
}

// The dashboard has no host StatusDot; the same 0.375rem dot from the shared tone tokens.
const DOT_TONES = { good: 'var(--dt-primary)', muted: 'var(--rk-text-tertiary)', warn: 'var(--rk-attention)', bad: 'var(--dt-destructive)' }
export function StatusDot({ className, tone = 'muted', ...props }) {
  return h('span', { ...props, 'aria-hidden': 'true', className: join('rk-dash-dot', className), style: { background: DOT_TONES[tone] } })
}

export function Loader({ className, label = 'Loading' }) {
  return h('span', { className: join('rk-dash-loader', className), role: 'status', 'aria-label': label })
}

// No host Markdown renderer on the dashboard: the shapes a result uses (lib/markdown-lite.js) as
// plain elements. Headings, lists and the lists under their items, tables, code, bold, italic and
// links; anything else stays text. A fragment link is a file a chat message names
// (lib/chat-files.js): it stays in the page, where MessageFiles.jsx opens its preview.
const anchor = span =>
  span.href.startsWith('#')
    ? h('a', { href: span.href }, span.code ? h('code', null, span.label) : span.label)
    : h('a', { href: span.href, rel: 'noopener noreferrer', target: '_blank' }, span.label)
const spans = text =>
  inlineSpans(text).map((span, index) => {
    const inner = span.href ? anchor(span) : span.code != null ? h('code', null, span.code) : span.text
    return span.bold ? h('strong', { key: index }, inner) : span.italic ? h('em', { key: index }, inner) : typeof inner === 'string' ? inner : h('span', { key: index }, inner)
  })
// A table sits in its own box, so one wider than the page scrolls sideways there and the page stays put.
const row = (tag, texts, align, key) => h('tr', { key }, ...texts.map((text, at) => h(tag, { key: at, 'data-align': align[at] ?? undefined }, ...spans(text))))
const table = (block, key) =>
  h('div', { key, className: 'rk-dash-table' }, h('table', null, h('thead', null, row('th', block.head, block.align)), h('tbody', null, ...block.rows.map((texts, at) => row('td', texts, block.align, at)))))
// A list or paragraph block inside `items` belongs to the item before it, so it is drawn inside that item.
const list = (block, key) => {
  const items = []
  for (const item of block.items) {
    const under = items[items.length - 1]
    if (typeof item === 'string') items.push(spans(item))
    else under.push(item.type === 'p' ? h('p', { key: `under-${under.length}` }, ...spans(item.text)) : list(item, `under-${under.length}`))
  }
  return h(block.type, { key, start: block.start }, ...items.map((children, at) => h('li', { key: at }, ...children)))
}
export function MessageTextContent({ text }) {
  return h(
    'div',
    { className: 'aui-md rk-dash-md' },
    ...markdownBlocks(text).map((block, index) =>
      block.type === 'table'
        ? table(block, index)
        : block.type === 'pre'
          ? h('pre', { key: index }, block.text)
          : block.type === 'ul' || block.type === 'ol'
            ? list(block, index)
            : h(block.type === 'h' ? 'h3' : 'p', { key: index }, ...spans(block.text))
    )
  )
}

export function Tip({ children }) {
  return children
}

// The composer's host pieces (ticket 05). The dashboard has no tooltips, so a key hint never
// shows; no host strings, so the composer's English ones do; and no host composer classes, so
// dashboard.css draws the backing layer and the round button.
export const KbdGroup = () => null
// No host notices on this page: a problem is said in place, under the box.
export const host = null
export const useI18n = () => ({ t: {} })
export const composerInputBacking = ''
export const PRIMARY_ICON_BTN = ''
export const GHOST_ICON_BTN = ''
export function DisclosureCaret({ className, open, size = '0.75rem' }) {
  return h(Codicon, { className: join('rk-dash-caret', open && 'rk-dash-caret-open', className), name: 'chevron-right', size })
}
// The host's pencil and steering wheel (Tabler's shapes), stroked in currentColor.
const stroked = (...paths) =>
  function Icon({ className }) {
    return h(
      'svg',
      { 'aria-hidden': 'true', className, fill: 'none', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round', strokeWidth: 2, viewBox: '0 0 24 24' },
      ...paths.map(d => h('path', { d, key: d }))
    )
  }
export const icons = {
  Pencil: stroked('M4 20h4l10.5 -10.5a2.828 2.828 0 1 0 -4 -4l-10.5 10.5v4', 'M13.5 6.5l4 4'),
  // The Attach menu's rows (ticket 07).
  FileText: stroked('M14 3v4a1 1 0 0 0 1 1h4', 'M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2z', 'M9 9l1 0', 'M9 13l6 0', 'M9 17l6 0'),
  ImageIcon: stroked('M15 8h.01', 'M3 6a3 3 0 0 1 3 -3h12a3 3 0 0 1 3 3v12a3 3 0 0 1 -3 3h-12a3 3 0 0 1 -3 -3v-12z', 'M3 16l5 -5c.928 -.893 2.072 -.893 3 0l5 5', 'M14 14l1 -1c.928 -.893 2.072 -.893 3 0l3 3'),
  Clipboard: stroked('M9 5h-2a2 2 0 0 0 -2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2 -2v-12a2 2 0 0 0 -2 -2h-2', 'M9 5a2 2 0 0 1 2 -2h2a2 2 0 0 1 2 2a2 2 0 0 1 -2 2h-2a2 2 0 0 1 -2 -2z'),
  SteeringWheel: stroked('M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0', 'M10 12a2 2 0 1 0 4 0a2 2 0 1 0 -4 0', 'M12 14v7', 'M10 12l-6.75 -2', 'M14 12l6.75 -2')
}

// No host GlyphSpinner on the dashboard: one still braille cell in the same box.
export function GlyphSpinner({ ariaLabel = 'Loading', className }) {
  return h('span', { 'aria-label': ariaLabel, className: join('rk-dash-glyph-spinner', className), role: 'img' }, '\u2802')
}

// The "+" menu (ticket 07) without the host's Radix menu: it opens above its button and closes on
// a pick, a press elsewhere or Escape, and gives the caret back to the button.
const Menu = createContext(null)
export function DropdownMenu({ children, open: given, onOpenChange }) {
  const [own, setOwn] = useState(false)
  const open = given ?? own
  const set = onOpenChange ?? setOwn
  const box = useRef(null)
  useEffect(() => {
    if (!open) return
    const away = event => {
      if (!box.current?.contains(event.target)) set(false)
    }
    const escape = event => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      set(false)
      box.current?.querySelector('[aria-haspopup]')?.focus()
    }
    document.addEventListener('pointerdown', away, true)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', away, true)
      document.removeEventListener('keydown', escape, true)
    }
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps
  return h(Menu.Provider, { value: { open, set } }, h('span', { className: 'rk-dash-menu', ref: box }, children))
}
export function DropdownMenuTrigger({ children, disabled }) {
  const menu = useContext(Menu)
  return cloneElement(children, { disabled, 'aria-expanded': menu.open, 'aria-haspopup': 'menu', 'data-state': menu.open ? 'open' : 'closed', onClick: () => menu.set(!menu.open) })
}
export function DropdownMenuContent({ children, className }) {
  return useContext(Menu).open ? h('div', { className: join('rk-dash-menu-content', className), role: 'menu' }, children) : null
}
export function DropdownMenuItem({ children, className, onSelect }) {
  const menu = useContext(Menu)
  const pick = event => {
    onSelect?.(event)
    if (!event.defaultPrevented) menu.set(false)
  }
  return h('button', { className: join('rk-dash-menu-item', className), onClick: pick, role: 'menuitem', type: 'button' }, children)
}
