// The files a chat message names (task-chat-parity ticket 03). Each path in the message is a link
// (lib/chat-files.js linkFiles, from the places the backend found); clicking it opens the file's
// preview under that message, and clicking it again closes it. The preview is read by task link,
// message and index, never by path, and Hermes' own file read decides what may be shown
// (reminders_kanban/api/chat-files-contract.md). The click is caught before the host sees it, so
// Desktop opens no file card or pane of its own behind the dialog. A link to a file that was not
// rewritten never reaches the host's renderer either: such a message is drawn inert.
// The backend only predicts what the host will draw, so what it drew is read back
// (lib/drawn-files.js) before it is painted and again whenever it changes: a file card, a local
// picture or a link the popup did not make turns the message inert, and a click opens a preview
// only for a link that reading matched to one of the popup's places.
// A picture the message shows (picture syntax, a media line, a link to an image: the places the
// backend marks `picture`) is not left for the host to read either. Its preview opens under the
// message by itself, in the same box, for the first few pictures; the rest stay links. It is
// described by the words the message gave it. A box's Open and Hide preview say which file they
// are for (in their names, not on screen), and Hide preview hands the keyboard back to the link
// that opened the preview.
import { Button, Codicon } from '@hermes/plugin-sdk'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { chatFileFailure, chatFilePath, chatFileView, linkFiles, pictureAlt, unlinked } from '../lib/chat-files.js'
import { drawnFiles, OWN } from '../lib/drawn-files.js'
import { badgeOf, OPEN_FAILED } from '../lib/result-files.js'
import { FilePreview } from './FilePreview.jsx'

const NONE = []
// The pictures that open by themselves under one message.
const SELF_OPENED = 4
// What a change to can turn a drawn message into something else.
const WATCHED = { attributeFilter: ['data', 'href', 'poster', 'src', 'srcdoc', 'srcset', 'title'], attributes: true, childList: true, subtree: true }

/**
 * row: a chat row (`id`, `text`, `files` when its words name any, `inert` when they aim a link
 * at a file the backend did not rewrite). source: { api, dest, occurrence, openFile } for the chat
 * on screen, or null where there is nothing to read from. openFile(path) → Promise<boolean> is
 * given only to a Desktop on the Mac that has the files.
 *
 * Returns `text` (the message's Markdown with its paths made links, or as written when inert),
 * `inert` (draw the text with the host's own links, images and cards off: MessageTextContent's
 * previewOnly), `ref` and `on` for the row that holds the rendered message, and `preview`: the
 * open files' boxes in the message's order, or null.
 */
export function useMessageFiles(row, source = null) {
  const drawn = useMemo(() => {
    const listed = !row.inert && Array.isArray(row.files) && row.files.length ? row.files : null
    if (!listed) return { text: row.text, inert: Boolean(row.inert), files: null }
    // With nothing to read from, each place shows its label: no link to a file is left either way.
    const text = linkFiles(row.text, listed, source ? undefined : unlinked)
    // Places that do not fit, or a text that holds the page's own link key, rewrote nothing: the
    // text's own links may not reach the host, and none of them can open a preview.
    return text == null ? { text: row.text, inert: true, files: null } : { text, inert: false, files: source ? listed : null }
  }, [row.files, row.inert, row.text, source])
  // The linked text the host drew something of its own for: that text is drawn inert from then on.
  const [flipped, setFlipped] = useState(null)
  const inert = drawn.inert || flipped === drawn.text
  const files = inert ? null : drawn.files
  const text = inert ? row.text : drawn.text
  // The files open under this message: { index, token, ask, view, failed }. view is null while
  // the file loads; failed says Open could not launch it.
  const [opened, setOpened] = useState(NONE)
  // Each read has its own number, so an answer goes to the box that asked and a late one nowhere.
  const asks = useRef(0)
  const ref = useRef(null)
  // The links the host drew that the last reading matched to a place: element → file index.
  const matched = useRef(new Map())
  // Whether that reading found the message safe: no picture opens itself before it has.
  const safe = useRef(false)
  // The web pictures seen in this text as drawn (lib/drawn-files.js): one that fails to load
  // later is still the web's.
  const web = useRef({ text: null, slots: null })
  // The pictures that open themselves, and the paths already opened that way: one the person hid
  // stays hidden however often the chat is drawn again.
  const pictures = useMemo(() => [...new Set((files ?? NONE).filter(file => file.picture).map(file => file.index))].slice(0, SELF_OPENED), [files])
  const offered = useRef(new Set())
  // An earlier run's chat can hold the entry id the chat on screen holds: its occurrence tells them apart.
  const id = `rk-chat-file-${[source?.occurrence, row.id].filter(Boolean).join('-').replace(/[^\w-]/g, '-')}`
  const fileAt = index => files?.find(item => item.index === index) ?? null
  // A file named in several places is described by the first that shows it as a picture in words
  // of its own, wherever that comes: a path written out before its picture leaves only the name.
  const told = index => files?.find(item => item.index === index && pictureAlt(item) !== item.name) ?? fileAt(index)
  // An open file is shown while the message still names that path at that place in its list.
  const shown = opened.flatMap(entry => (fileAt(entry.index)?.token === entry.token ? [{ ...entry, file: fileAt(entry.index) }] : [])).sort((one, other) => one.index - other.index)

  const load = (file, kept) => {
    const ask = ++asks.current
    setOpened(list => [...list.filter(entry => entry.index !== file.index && kept(entry)), { index: file.index, token: file.token, ask, view: null, failed: false }])
    source.api
      .get(chatFilePath(source.dest, source.occurrence, row.id, file.index))
      .then(chatFileView, chatFileFailure)
      .then(view => setOpened(list => (view ? list.map(entry => (entry.ask === ask ? { ...entry, view } : entry)) : list.filter(entry => entry.ask !== ask))))
  }
  const close = index => setOpened(list => list.filter(entry => entry.index !== index))
  // Hide preview takes itself off the page, and the keyboard goes back to the link that opened
  // the preview (two links to one file share an index: `openers` holds which was clicked). With
  // that link gone it goes to the file's first link, and with none left, or the whole message
  // gone, to the thread's list (TaskPanel.jsx Thread), which outlives every message.
  const openers = useRef(new Map())
  const back = useRef(null)
  const hide = index => {
    back.current = { index, opener: openers.current.get(index) ?? null, thread: ref.current?.closest('.rk-thread') ?? null }
    close(index)
  }
  // A click opens one file at a time; a picture that opens itself keeps its own place besides.
  const toggle = (index, anchor) => {
    openers.current.delete(index)
    if (shown.some(entry => entry.index === index)) return close(index)
    const file = fileAt(index)
    if (!file) return
    openers.current.set(index, anchor)
    load(file, entry => pictures.includes(index) || pictures.includes(entry.index))
  }

  const launch = async entry => {
    const failed = value => setOpened(list => list.map(item => (item.ask === entry.ask ? { ...item, failed: value } : item)))
    failed(false)
    const done = await Promise.resolve(source.openFile(entry.view.path)).catch(() => false)
    if (!done) failed(true)
  }

  // The renderer draws the links, so what each one controls is marked on its element afterwards.
  const mark = () => {
    for (const [anchor, index] of matched.current) {
      const expanded = shown.some(entry => entry.index === index)
      anchor.setAttribute('aria-expanded', String(expanded))
      if (expanded) anchor.setAttribute('aria-controls', `${id}-${index}`)
      else anchor.removeAttribute('aria-controls')
    }
  }
  // Reads what the host drew. Not safe: the row is kept out of sight until it is drawn inert.
  const read = () => {
    const node = ref.current
    if (web.current.text !== drawn.text) web.current = { text: drawn.text, slots: new WeakSet() }
    const links = node && !inert ? drawnFiles(node, files ?? NONE, undefined, web.current.slots) : null
    matched.current = links ?? new Map()
    safe.current = Boolean(links)
    if (links) mark()
    else if (node && !inert) {
      node.style.visibility = 'hidden'
      setFlipped(drawn.text)
    }
    return links
  }
  const reading = useRef(read)
  reading.current = read

  // Before the first paint, and again on every change the host makes later: its file cards and
  // local pictures arrive after the text does.
  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    node.style.visibility = ''
    if (inert) return void ((matched.current = new Map()), (safe.current = false))
    reading.current()
    const watch = new MutationObserver(() => reading.current())
    watch.observe(node, WATCHED)
    return () => watch.disconnect()
  }, [inert, files, text])
  useEffect(() => {
    mark()
    const from = back.current
    back.current = null
    if (!from) return
    const links = [...matched.current].flatMap(([anchor, at]) => (at === from.index && anchor.isConnected ? [anchor] : []))
    const to = links.includes(from.opener) ? from.opener : (links[0] ?? from.thread)
    to?.focus()
  })
  // The message taken away as Hide preview was pressed: no link of it is left to go back to.
  useEffect(
    () => () => {
      if (back.current?.thread?.isConnected) back.current.thread.focus()
    },
    []
  )
  // Once the message is drawn and read back as safe, its pictures open.
  useEffect(() => {
    if (!safe.current) return
    for (const file of pictures.map(fileAt)) {
      if (offered.current.has(file.token)) continue
      offered.current.add(file.token)
      load(file, () => true)
    }
  }, [pictures])

  // A click inside the message's own words: not one inside an open preview. What the host drew is
  // read once more first, so a link opens a preview only when that reading matched it to a place.
  const pick = event => {
    if (!event.target?.closest || event.target.closest(OWN)) return
    const links = read()
    const index = links?.get(event.target.closest('a'))
    if (links && index == null) return
    event.preventDefault()
    event.stopPropagation()
    if (links && event.type === 'click') toggle(index, event.target.closest('a'))
  }

  const preview = shown.length
    ? shown.map(entry => {
        const { file } = entry
        const path = entry.view?.path ?? null
        return (
          <div className="rk-file rk-msg-file" key={file.index}>
            <div className="rk-file-row">
              <span aria-hidden="true" className="rk-file-tile">
                {badgeOf(file.name)}
              </span>
              <span className="rk-file-text">
                <span className="rk-file-name" dir="auto" title={path ?? file.token}>
                  {file.name}
                </span>
              </span>
              {source.openFile && path && (
                <Button aria-label={`Open ${file.name}`} onClick={() => void launch(entry)} size="xs" variant="ghost">
                  Open
                </Button>
              )}
              <Button aria-controls={`${id}-${file.index}`} aria-expanded="true" aria-label={`Hide preview of ${file.name}`} onClick={() => hide(file.index)} size="xs" variant="ghost">
                Hide preview
              </Button>
            </div>
            {entry.failed && (
              <p className="rk-composer-note" data-tone="danger" role="alert">
                <Codicon name="warning" size="0.75rem" />
                {OPEN_FAILED}
              </p>
            )}
            <FilePreview alt={pictureAlt(told(file.index))} body={entry.view?.body ?? null} id={`${id}-${file.index}`} name={file.name} />
          </div>
        )
      })
    : null

  return { text, inert, ref, on: inert ? null : { onAuxClickCapture: pick, onClickCapture: pick }, preview }
}
