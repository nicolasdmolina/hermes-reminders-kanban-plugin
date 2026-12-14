// Result files (spec #155, "Result files"): the files a finished result names, listed above
// Accept. The attention feed lists them (`attention.files`); GET /result-files/{task}/{run}/{index}
// previews one. Nothing is copied and nothing reaches the reminder. Pure: no host imports.
// Contract: reminders_kanban/api/result-files-contract.md.
import { classifyLinkError } from './task-link.js'

// Kept in step with reminders_kanban/api/result_files.py, which serves the preview.
export const TEXT_LIMIT = 256 * 1024
export const IMAGE_LIMIT = 4 * 1024 * 1024
const MARKDOWN = new Set(['md', 'markdown'])
const TEXT = new Set(['txt', 'log', 'csv', 'tsv', 'json', 'yaml', 'yml', 'toml', 'xml', 'ini', 'html', 'css', 'js', 'ts', 'py', 'sh'])
const IMAGES = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp'])

/** A file name's extension, lower case, or '' when it has none (a dotfile has none). */
export function extensionOf(name) {
  const match = /[^./][^/]*\.([^./]+)$/.exec(String(name ?? ''))
  return match ? match[1].toLowerCase() : ''
}

/** How Preview shows a file: 'markdown', 'text', 'image', or null when it offers Open only. */
export function previewKind(name) {
  const extension = extensionOf(name)
  if (MARKDOWN.has(extension)) return 'markdown'
  if (TEXT.has(extension)) return 'text'
  return IMAGES.has(extension) ? 'image' : null
}

/** Whether Preview is offered: a kind it renders, at a size under that kind's cap. */
export function previewable(file) {
  const kind = previewKind(file?.name)
  return Boolean(kind) && Number.isFinite(file?.size) && file.size <= (kind === 'image' ? IMAGE_LIMIT : TEXT_LIMIT)
}

/** A size the way Finder writes it (powers of 1000): "1 byte", "640 bytes", "14 KB", "1.2 MB". */
export function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1000) return bytes === 1 ? '1 byte' : `${bytes} bytes`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1000
  let unit = 0
  // Round first, so 999,999 bytes reads "1 MB", not "1000 KB".
  while (unit < units.length - 1 && Math.round(value) >= 1000) {
    value /= 1000
    unit++
  }
  const shown = unit > 0 && value < 10 ? Math.round(value * 10) / 10 : Math.round(value)
  return `${shown} ${units[unit]}`
}

/** The short type tag on a file's tile: its extension, up to four letters, or FILE. */
export function badgeOf(name) {
  const extension = extensionOf(name)
  return (MARKDOWN.has(extension) ? 'md' : extension.slice(0, 4) || 'file').toUpperCase()
}

/**
 * Whether this Desktop runs on the Mac that holds the files (the one Hermes runs on), so Open can
 * launch them: its local connection, in the app itself, not the Desktop served to a browser.
 * connection: the window's connection id ('local' for the Hermes on this Mac). browserHosted: the
 * host marks a browser-served Desktop (`<html data-hermes-desktop-host="browser">`).
 */
export const filesHere = ({ connection, browserHosted = false }) => connection === 'local' && !browserHosted

/**
 * The files to list above Accept, or [] when there are none to show. attention: the feed's
 * attention for this task (`tasks[].attention`); only a result has files, and only the result on
 * screen (resultRun, when known) shows them, so a feed a read behind never lists another
 * result's files. here: filesHere's answer. missing: indexes the preview route said were gone
 * since the feed was read.
 */
export function resultFileRows(attention, { here = false, resultRun = null, missing = [] } = {}) {
  if (attention?.kind !== 'result' || !Array.isArray(attention.files) || !attention.files.length) return []
  if (resultRun != null && attention.run_id !== resultRun) return []
  const mac = attention.files_mac ? `On ${attention.files_mac}` : 'On the Mac that runs Hermes'
  return attention.files.map(file => {
    const gone = file.available === false || missing.includes(file.index)
    return {
      index: file.index,
      name: file.name || 'Untitled file',
      badge: badgeOf(file.name),
      size: formatSize(file.size),
      missing: gone,
      preview: !gone && previewable(file),
      // Open launches the path on this Mac, so only a Desktop on the Mac that has the file offers it.
      open: !gone && here && Boolean(file.path),
      path: file.path ?? null,
      where: gone || here ? null : mac
    }
  })
}

/** What Open says when the Mac could not launch the file. */
export const OPEN_FAILED = "Couldn't open it. It may have been moved or deleted."

/** The route a file's Preview reads: by task, run and index, never by path. */
export const previewPath = (taskId, runId, index) => `/result-files/${encodeURIComponent(taskId)}/${encodeURIComponent(runId)}/${encodeURIComponent(index)}`

const NOTICES = {
  missing: 'This file was moved or deleted.',
  too_large: 'Too large to preview.',
  not_previewable: 'No preview for this kind of file.',
  not_found: 'This file is no longer part of the result.',
  unavailable_owner: "Can't reach the Hermes that has this file."
}

/**
 * What an opened Preview shows, from the route's answer: { kind: 'image', src, alt },
 * { kind: 'markdown' | 'text', text }, or { kind: 'notice', text, missing } saying why not.
 */
export function previewBody(response, name) {
  if (response?.status === 'ok' && response.kind === 'image' && response.data && response.media_type) {
    return { kind: 'image', src: `data:${response.media_type};base64,${response.data}`, alt: name ?? response.name ?? '' }
  }
  if (response?.status === 'ok' && (response.kind === 'markdown' || response.kind === 'text')) {
    return { kind: response.kind, text: String(response.text ?? '') }
  }
  return { kind: 'notice', text: NOTICES[response?.status] ?? "Couldn't load the preview.", missing: response?.status === 'missing' }
}

/**
 * What an opened Preview shows when its read failed, or null when a newer view took its place.
 * The route answers 404 for a file that is not recorded on that run (`not_found`).
 */
export function previewFailure(error) {
  const kind = classifyLinkError(error)
  if (kind === 'superseded') return null
  return previewBody({ status: kind === 'backend_missing' ? 'not_found' : null })
}
