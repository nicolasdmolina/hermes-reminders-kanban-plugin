// What the host drew for a chat message, read back from the page (task-chat-parity ticket 03).
// The backend predicts what Hermes' renderer will do with a message's text
// (reminders_kanban/chat_preview/files.py); this checks what it did. A message is safe when the
// only links in it are web links and the file links the popup made, one for each place and in
// their order, and nothing in it shows a file of the host's own choosing. Read against Hermes
// Desktop 0.23.6 (test/fixtures/host-markdown.json is that renderer's own output):
//   - a file card (components/chat/preview-attachment.tsx) carries no mark of its own: it is the
//     file's name, titled with its path, beside the buttons that open it;
//   - a picture sits in `data-slot="aui_markdown-image"`, and a local one has no `img` in it
//     until the host has read the file. A web picture has an `img` naming the web from the
//     start; if that fails to load, the host puts a line of its own in the slot, and then the
//     same picture as the gateway fetched it, in a `data:` address;
//   - a local video or sound is a plain `video` or `audio` with a `file:` source;
//   - a `mermaid` fence is an image the host drew from the fence's own text
//     (components/assistant-ui/embeds/mermaid-embed.tsx), and a footnote is two jump links the
//     host marks as its own. Both are let through by those marks, so such a message keeps its
//     file links.
// Pure: no host imports.
import { fileOf } from './chat-files.js'

const WEB = /^(?:https?:\/\/|mailto:)/i
const REMOTE = /^https?:\/\//i
// What can show or run something from a source: each must name the web.
const SOURCED = 'img, video, audio, source, track, embed, object, iframe'
const FRAMED = new Set(['EMBED', 'IFRAME', 'OBJECT'])
const remote = (element, name) => !element.hasAttribute(name) || REMOTE.test(element.getAttribute(name).trim())
// A diagram the host drew: its SVG carried in the address, under the button that opens it.
const diagram = media =>
  media.tagName === 'IMG' &&
  (media.getAttribute('src') ?? '').startsWith('data:image/svg+xml;charset=utf-8,') &&
  !media.hasAttribute('srcset') &&
  Boolean(media.closest('button[aria-label="Open diagram"]')) &&
  !media.closest('[data-slot="aui_markdown-image"]')
// A footnote's jump to its note or back.
const footnote = (anchor, href) =>
  (anchor.hasAttribute('data-footnote-ref') && /^#user-content-fn-[\w-]+$/.test(href)) ||
  (anchor.hasAttribute('data-footnote-backref') && /^#user-content-fnref-[\w-]+$/.test(href))
const local = media =>
  !diagram(media) &&
  (FRAMED.has(media.tagName) ||
    !remote(media, 'src') ||
    !remote(media, 'poster') ||
    (media.getAttribute('srcset') ?? '').split(',').some(candidate => candidate.trim() && !REMOTE.test(candidate.trim())))
const SLOT = '[data-slot="aui_markdown-image"]'
const FETCHED = /^data:/i
// Whether a picture slot holds one `img` and no other source, its address matching `named`.
const holds = (slot, named) => {
  const media = [...slot.querySelectorAll(SOURCED)]
  return media.length === 1 && media[0].tagName === 'IMG' && !media[0].hasAttribute('srcset') && named.test((media[0].getAttribute('src') ?? '').trim())
}
/** The popup's own parts of a message row: nothing in them was drawn by the host. */
export const OWN = '.rk-msg-file, .rk-msg-label, .rk-partial-head'

/**
 * The file links the host drew inside `root` for `files` (the places the popup linked, in the
 * message's order): a Map from each link's element to its file's index. Returns null when the
 * message is not safe to leave active: a link that is neither a web link nor one of those, links
 * that do not match the places one for one, a file card, or a picture, video, sound or frame
 * whose source is not on the web.
 *
 * `web` is a WeakSet the caller keeps for one drawn text. A picture slot is noted in it while
 * its picture names the web; from then on that slot may hold the host's own line for a picture
 * that failed to load, or the picture as the gateway fetched it. Without it, and for a slot
 * never read while it named the web, both are taken for a local picture.
 */
export function drawnFiles(root, files = [], own = OWN, web = null) {
  const all = selector => [...root.querySelectorAll(selector)].filter(element => !element.closest(own))
  const links = new Map()
  for (const anchor of all('a[href], area[href]')) {
    const href = anchor.getAttribute('href')
    const index = fileOf(href)
    if (index != null) links.set(anchor, index)
    else if (!WEB.test(href.trim()) && !footnote(anchor, href)) return null
  }
  const drawn = [...links.values()]
  if (drawn.length !== files.length || files.some((file, at) => file.index !== drawn[at])) return null
  const slots = all(SLOT)
  if (web) for (const slot of slots) if (holds(slot, REMOTE)) web.add(slot)
  const noted = slot => Boolean(slot && web?.has(slot))
  if (all(SOURCED).some(media => local(media) && !(noted(media.closest(SLOT)) && holds(media.closest(SLOT), FETCHED)))) return null
  if (slots.some(slot => !slot.querySelector('img') && !noted(slot))) return null
  if (all('[title] ~ button').length) return null
  return links
}
