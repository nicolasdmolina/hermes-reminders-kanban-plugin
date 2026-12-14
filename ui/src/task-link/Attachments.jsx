// Files and pictures in the task popup's box (ticket 07), as the regular chat composer shows them
// (the host's context-menu.tsx, attachments.tsx and chat-drop-overlay.tsx, none of them
// exported): the "+" button left of the field with its Attach menu, a pill per file over the
// field with its thumbnail or icon, its name and a Remove that shows on hover, and the sheet that
// says what a drop does. A pill opens its preview under the pills. What goes with which message,
// and the bytes, are ChatSay.jsx's (lib/attachments.js, lib/attachment-bytes.js).
// Styles: task-link.css (.rk-attach, .rk-attachments).
import * as sdk from '@hermes/plugin-sdk'
import { Codicon, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, icons, Tip } from '@hermes/plugin-sdk'
import { useEffect, useId, useRef, useState } from 'react'

import { bytes } from '../lib/attachment-bytes.js'
import { newKey, store } from './ComposerField.jsx'
import { textual, unnamed } from '../lib/attachments.js'
import { FilePreview } from './FilePreview.jsx'

// The pictures Hermes admits: the Images… pick offers only these (lib/attachments.js pictureOf).
const PICTURE_TYPES = 'image/png,image/jpeg,image/gif,image/webp'
// The most of a text file a preview shows (lib/result-files.js TEXT_LIMIT).
const TEXT_PREVIEW = 256 * 1024

// Where an open popup lists the files it holds, under its own entry, so another popup's Remove,
// in this window or another, never takes bytes it still needs. Kept drafts, saves and sends name
// theirs under KEPT (lib/task-link.js draftKey).
const HOLDS = 'rk-attachment-hold:'
const KEPT = 'rk-task-draft:'

export function useAttachmentHold(now, blobs, setBlobs) {
  // Once a file is in no draft and no unconfirmed send here, its bytes go, unless something else
  // still names it: a kept draft, save or send (also one a closed popup left), or another open
  // popup's hold. This popup's own entry is written after the composer saves its draft.
  const [hold] = useState(() => `${HOLDS}${newKey()}`)
  const held = useRef(now)
  useEffect(() => {
    store.write(hold, now.size ? [...now] : null)
    const left = [...held.current].filter(id => !now.has(id))
    held.current = now
    if (!left.length) return
    const elsewhere = [...store.keys(KEPT), ...store.keys(HOLDS)].filter(key => key !== hold).map(key => store.read(key))
    const gone = unnamed(left, elsewhere)
    if (gone.length) void bytes().drop(gone)
    setBlobs(current => new Map([...current].filter(([id]) => now.has(id))))
  }, [hold, now, setBlobs])
  // A cached page can be discarded without another event. Release its hold if it can
  // restore every file from memory, keeping protection for reads still in progress.
  const copies = useRef(blobs)
  copies.current = blobs
  useEffect(() => {
    const clear = () => store.write(hold, null)
    const hide = event => {
      if (!event.persisted || [...held.current].every(id => copies.current.has(id))) clear()
    }
    const restore = event => {
      if (!event.persisted || !held.current.size) return
      store.write(hold, [...held.current])
      for (const id of held.current) {
        const blob = copies.current.get(id)
        if (blob) void bytes().put(id, blob)
      }
    }
    window.addEventListener('pagehide', hide)
    window.addEventListener('pageshow', restore)
    return () => {
      window.removeEventListener('pagehide', hide)
      window.removeEventListener('pageshow', restore)
      clear()
    }
  }, [hold])
}

/** A menu row with the host's icon at its size. */
function Item({ icon: Icon, children, ...props }) {
  return (
    <DropdownMenuItem className="rk-attach-item" {...props}>
      {Icon ? <Icon aria-hidden className="rk-attach-item-icon" /> : null}
      <span>{children}</span>
    </DropdownMenuItem>
  )
}

/**
 * The "+" button and its Attach menu: Files…, Images…, and Paste image where the page can read
 * the clipboard. onFiles gets what the person picked, in order. onPasteImage reads the clipboard.
 */
export function AttachButton({ copy, disabled = false, onFiles, onPasteImage = null }) {
  const files = useRef(null)
  const images = useRef(null)
  const picked = event => {
    const chosen = [...(event.target.files ?? [])]
    event.target.value = ''
    if (chosen.length) onFiles(chosen)
  }
  return (
    <span className="rk-attach">
      <DropdownMenu>
        <Tip label={copy.addContext} side="top">
          <DropdownMenuTrigger asChild disabled={disabled}>
            <button aria-label={copy.addContext} className={`rk-attach-btn ${sdk.GHOST_ICON_BTN ?? ''}`} disabled={disabled} onMouseDown={event => event.preventDefault()} type="button">
              <Codicon name="add" size="0.875rem" />
            </button>
          </DropdownMenuTrigger>
        </Tip>
        <DropdownMenuContent align="start" className="rk-attach-menu" side="top" sideOffset={6}>
          <div className="rk-attach-label">{copy.attachLabel}</div>
          <Item icon={icons?.FileText} onSelect={() => files.current?.click()}>
            {copy.files}
          </Item>
          <Item icon={icons?.ImageIcon} onSelect={() => images.current?.click()}>
            {copy.images}
          </Item>
          {onPasteImage && (
            <Item icon={icons?.Clipboard} onSelect={() => void onPasteImage()}>
              {copy.pasteImage}
            </Item>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <input aria-hidden className="rk-attach-input" data-pick="files" multiple onChange={picked} ref={files} tabIndex={-1} type="file" />
      <input accept={PICTURE_TYPES} aria-hidden className="rk-attach-input" data-pick="images" multiple onChange={picked} ref={images} tabIndex={-1} type="file" />
    </span>
  )
}

/**
 * Whether the page may read the clipboard, for the menu's Paste image. Desktop refuses every page
 * that permission (its main process allows only capture and fullscreen), and says so to the
 * permission check: there the item would only ever fail, so it is not offered. A browser that
 * asks first, or cannot say, keeps it.
 */
export function useClipboardRead() {
  const able = typeof navigator !== 'undefined' && typeof navigator.clipboard?.read === 'function'
  const [denied, setDenied] = useState(false)
  useEffect(() => {
    if (!able || typeof navigator.permissions?.query !== 'function') return
    let live = true
    navigator.permissions.query({ name: 'clipboard-read' }).then(
      status => live && setDenied(status.state === 'denied'),
      () => {}
    )
    return () => {
      live = false
    }
  }, [able])
  return able && !denied
}

/** An object URL for a blob while it is shown, revoked when it is not. */
function useObjectUrl(blob) {
  const [url, setUrl] = useState(null)
  useEffect(() => {
    if (!blob || typeof URL?.createObjectURL !== 'function') return setUrl(null)
    const made = URL.createObjectURL(blob)
    setUrl(made)
    return () => URL.revokeObjectURL(made)
  }, [blob])
  return url
}

function Tile({ blob, item }) {
  const url = useObjectUrl(item.kind === 'image' ? blob : null)
  return (
    <span aria-hidden className="rk-attachment-tile">
      {url ? <img alt="" className="rk-attachment-thumb" src={url} /> : <Codicon name={item.missing ? 'warning' : item.kind === 'image' ? 'file-media' : 'file'} size="0.875rem" />}
    </span>
  )
}

// A PDF by its type or its name. It shows as one only when its first bytes say so, and then
// from a local copy typed application/pdf whatever the file said, so the frame can only ever
// show the browser's PDF viewer, never a page (Desktop's own preview does the same).
const PDF_HEAD = '%PDF-'
const pdfNamed = item => item.kind === 'file' && (item.type === 'application/pdf' || /\.pdf$/i.test(item.name))

/** What the open pill's preview shows (FilePreview.jsx's body), or null while it loads. */
function usePreviewBody(item, blob, copy) {
  const url = useObjectUrl(item && item.kind === 'image' ? blob : null)
  // The PDF copy, false for a file named so that is not one, null until its head is read.
  const [pdf, setPdf] = useState(null)
  const pdfUrl = useObjectUrl(pdf || null)
  useEffect(() => {
    setPdf(null)
    if (!item || !blob || !pdfNamed(item)) return
    let live = true
    blob
      .slice(0, PDF_HEAD.length)
      .text()
      .then(
        head => live && setPdf(head === PDF_HEAD ? blob.slice(0, blob.size, 'application/pdf') : false),
        () => live && setPdf(false)
      )
    return () => {
      live = false
    }
  }, [item, blob])
  const [text, setText] = useState(null)
  useEffect(() => {
    setText(null)
    if (!item || !blob || !textual(item)) return
    let live = true
    blob
      .slice(0, TEXT_PREVIEW)
      .text()
      .then(
        read => live && setText({ kind: 'text', text: read }),
        () => live && setText({ kind: 'notice', text: copy.previewUnavailable })
      )
    return () => {
      live = false
    }
  }, [item, blob, copy.previewUnavailable])
  if (!item) return null
  if (!blob) return { kind: 'notice', text: copy.previewUnavailable }
  if (item.kind === 'image') return url ? { kind: 'image', src: url, alt: item.name } : null
  if (pdfNamed(item)) return pdf === false ? { kind: 'notice', text: copy.previewUnavailable } : pdfUrl ? { kind: 'pdf', src: pdfUrl, title: item.name } : null
  return textual(item) ? text : { kind: 'notice', text: copy.previewUnavailable }
}

/**
 * The pills over the field, in the order added. files: the box's descriptors (lib/attachments.js),
 * each with `missing` when its bytes are gone. blobs: their bytes by id, for the thumbnails and
 * the preview. onRemove(item) takes one back; the caret stays in the box.
 */
export function AttachmentPills({ blobs, copy, files, onRemove }) {
  const [open, setOpen] = useState(null)
  const previewId = useId()
  const shown = files.find(item => item.id === open) ?? null
  const body = usePreviewBody(shown, shown ? (blobs.get(shown.id) ?? null) : null, copy)
  if (!files.length) return null
  return (
    <div className="rk-attachments-wrap">
      <ul aria-label="Attachments" className="rk-attachments">
        {files.map(item => (
          <li className="rk-attachment" data-kind={item.kind} data-missing={item.missing || undefined} key={item.id}>
            <button
              aria-controls={open === item.id ? previewId : undefined}
              aria-expanded={open === item.id}
              aria-label={copy.previewLabel(item.name)}
              className="rk-attachment-pill"
              onClick={() => setOpen(current => (current === item.id ? null : item.id))}
              onMouseDown={event => event.preventDefault()}
              type="button"
            >
              <Tile blob={blobs.get(item.id)} item={item} />
              <span className="rk-attachment-name">{item.name}</span>
            </button>
            <button
              aria-label={copy.removeAttachment(item.name)}
              className="rk-attachment-remove"
              onClick={() => {
                if (open === item.id) setOpen(null)
                onRemove(item)
              }}
              onMouseDown={event => event.preventDefault()}
              type="button"
            >
              <Codicon name="close" size="0.625rem" />
            </button>
          </li>
        ))}
      </ul>
      {shown && <FilePreview body={body} id={previewId} name={shown.name} />}
    </div>
  )
}

/** Whether a drag carries files (not text or a link being moved). */
const carriesFiles = event => [...(event.dataTransfer?.types ?? [])].includes('Files')

/**
 * The drop target: handlers for the area files may be dropped on, and whether files are over it
 * now (the sheet shows while they are). onFiles gets the dropped files in order. Off while the box
 * edits a waiting message.
 */
export function useFileDrop(onFiles, enabled = true) {
  const [over, setOver] = useState(false)
  const depth = useRef(0)
  useEffect(() => {
    if (!enabled) {
      depth.current = 0
      setOver(false)
    }
  }, [enabled])
  const handlers = {
    onDragEnter: event => {
      if (!enabled || !carriesFiles(event)) return
      event.preventDefault()
      depth.current += 1
      setOver(true)
    },
    onDragOver: event => {
      if (!enabled || !carriesFiles(event)) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    },
    onDragLeave: event => {
      if (!enabled || !carriesFiles(event)) return
      depth.current = Math.max(0, depth.current - 1)
      if (!depth.current) setOver(false)
    },
    onDrop: event => {
      if (!enabled || !carriesFiles(event)) return
      event.preventDefault()
      depth.current = 0
      setOver(false)
      const dropped = [...(event.dataTransfer?.files ?? [])]
      if (dropped.length) onFiles(dropped)
    }
  }
  return { over, handlers }
}

/** The sheet over the box while files are dragged over it: what letting go does. */
export function DropSheet({ copy, over }) {
  return (
    <div aria-hidden className="rk-drop-sheet" data-over={over || undefined}>
      <span className="rk-drop-label">{copy.dropFiles}</span>
    </div>
  )
}
