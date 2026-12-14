// Files and pictures that go with a message from the task popup (ticket 07), as the regular chat
// composer takes them: from its "+" menu, a drop or a paste. The box keeps each one as a
// descriptor ({ id, kind, name, size, type }) in the order it was added; the bytes themselves stay
// in lib/attachment-bytes.js under that id until the message no longer needs them. A send carries
// the bytes, never a path (chat-messages-contract.md, "Files and pictures"). Pure, so the limits
// and the names are tested without a browser; ChatSay.jsx owns the state.

// The server's limits (typed.ATTACH_LIMIT, ATTACH_BYTES, ATTACH_TOTAL, NAME_LIMIT).
export const ATTACH_LIMIT = 10
export const ATTACH_BYTES = 25 * 1024 * 1024
export const ATTACH_TOTAL = 50 * 1024 * 1024
export const NAME_LIMIT = 255

// The pictures Hermes admits, by their first bytes (typed._picture): anything else goes as a file.
const PICTURES = [
  { head: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], ext: 'png', type: 'image/png' },
  { head: [0xff, 0xd8, 0xff], ext: 'jpg', type: 'image/jpeg' },
  { head: [0x47, 0x49, 0x46, 0x38, 0x37, 0x61], ext: 'gif', type: 'image/gif' },
  { head: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61], ext: 'gif', type: 'image/gif' }
]
const starts = (bytes, head, at = 0) => head.every((byte, index) => bytes[at + index] === byte)

/** The picture these first bytes are ({ ext, type }), or null for one Hermes would take as a file. */
export function pictureOf(head) {
  const bytes = head instanceof Uint8Array ? head : new Uint8Array(head ?? [])
  if (starts(bytes, [0x52, 0x49, 0x46, 0x46]) && starts(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return { ext: 'webp', type: 'image/webp' }
  const found = PICTURES.find(picture => starts(bytes, picture.head))
  return found ? { ext: found.ext, type: found.type } : null
}

// Characters a name may not have (typed._NAME): slashes and control characters.
const UNNAMED = /[/\\\u0000-\u001f\u007f]/g

/**
 * The name a file goes under: its own, with any slash or control character made a dash and cut
 * to the server's length with its extension kept. A pasted picture often has none, or a generic
 * one: it is "Pasted image.<ext>".
 */
export function attachmentName(name, picture = null) {
  let clean = String(name ?? '').replace(UNNAMED, '-').trim()
  if (!clean || /^\.+$/.test(clean)) clean = picture ? `Pasted image.${picture.ext}` : 'File'
  if (clean.length <= NAME_LIMIT) return clean
  const dot = clean.lastIndexOf('.')
  const ext = dot > 0 && clean.length - dot <= 16 ? clean.slice(dot) : ''
  return clean.slice(0, NAME_LIMIT - ext.length) + ext
}

const megabytes = bytes => `${Math.round(bytes / (1024 * 1024))} MB`

/**
 * Which of `incoming` ({ name, size }, in the order given) can join the box's `current`
 * descriptors: { take: their indexes, refusal: words for the first one left out, or null }.
 * One that would break a limit is left out and the rest are still taken, as the regular chat's
 * drop does with the files it cannot attach.
 */
export function admit(current, incoming) {
  let count = current.length
  let total = current.reduce((sum, item) => sum + (item.size ?? 0), 0)
  const take = []
  let refusal = null
  incoming.forEach((file, index) => {
    const size = Number(file?.size) || 0
    let why = null
    if (count >= ATTACH_LIMIT) why = `Up to ${ATTACH_LIMIT} files can go with one message.`
    else if (size <= 0) why = `${attachmentName(file?.name)} is empty.`
    else if (size > ATTACH_BYTES) why = `${attachmentName(file?.name)} is over ${megabytes(ATTACH_BYTES)}.`
    else if (total + size > ATTACH_TOTAL) why = `One message can carry up to ${megabytes(ATTACH_TOTAL)}.`
    if (why) {
      refusal ??= why
      return
    }
    take.push(index)
    count += 1
    total += size
  })
  return { take, refusal }
}

/** What a box's descriptors are for a row and the kept outbox: { kind, name } each, in order. */
export const listed = files => (files ?? []).map(({ kind, name }) => ({ kind, name }))

/** Descriptors kept from before the popup closed: only well-formed ones, in their order. */
export function restoredFiles(files) {
  if (!Array.isArray(files)) return []
  return files
    .filter(item => item && typeof item.id === 'string' && (item.kind === 'image' || item.kind === 'file') && typeof item.name === 'string' && item.name)
    .slice(0, ATTACH_LIMIT)
    .map(({ id, kind, name, size, type }) => ({ id, kind, name, size: Number(size) || 0, type: typeof type === 'string' ? type : '' }))
}

/** The ids a box and its outbox still need the bytes of. */
export function heldIds(files, outbox) {
  const ids = new Set((files ?? []).map(item => item.id))
  for (const entry of outbox ?? []) for (const item of entry.files ?? []) ids.add(item.id)
  return ids
}

/**
 * Of `ids`, the ones nothing in `entries` names: entries are what else is kept on the page (kept
 * drafts, saves and sends, other popups' holds), read as stored. An id is a random key, so any
 * mention of it is that file.
 */
export function unnamed(ids, entries) {
  const kept = entries.map(entry => JSON.stringify(entry) ?? '')
  return ids.filter(id => !kept.some(raw => raw.includes(id)))
}

/** The order a send lists them in, as the row and Hermes have them: files ahead of pictures. */
export const rowOrder = items => [...(items ?? []).filter(item => item.kind !== 'image'), ...(items ?? []).filter(item => item.kind === 'image')]

/** Whether a preview can show these bytes as text: a text type, or a name with a text extension. */
const TEXTUAL = /\.(txt|md|markdown|csv|tsv|json|jsonl|ya?ml|toml|ini|log|xml|html?|css|js|jsx|mjs|ts|tsx|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|sh|zsh|sql)$/i
export const textual = item => item.kind !== 'image' && ((item.type ?? '').startsWith('text/') || /json|xml|yaml|javascript/.test(item.type ?? '') || TEXTUAL.test(item.name))
