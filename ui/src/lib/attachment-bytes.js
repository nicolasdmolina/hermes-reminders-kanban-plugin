// Where the bytes of a box's files and pictures wait (ticket 07): the draft keeps only their
// descriptors in localStorage (lib/attachments.js), which has no room for a picture, so the bytes
// are in this window's IndexedDB under the descriptor's id. A popup closed before the message
// went, or before Hermes confirmed it, opens again with them, and Retry posts the same bytes under
// the same key. A popup drops a file's bytes once nothing it holds names that file any more, and
// nothing else does either: no draft, save or send kept on the page, and no other open popup
// (task-link/ChatSay.jsx). It never clears bytes it does not hold, which another popup on the same
// task may have just saved.
// Where IndexedDB is missing or refused (a private window), they live in memory for as long as
// the page does.
// Nothing here reads a path: every blob came from the person's own pick, drop or paste.

const DATABASE = 'reminders-kanban-attachments'
const STORE = 'bytes'

function opened(indexedDB) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' })
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('blocked'))
  })
}

const done = request =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })

const finished = transaction =>
  new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })

/** The bytes kept in memory: the same calls, for a page with no IndexedDB. */
function memoryStore() {
  const kept = new Map()
  return {
    async put(id, blob) {
      kept.set(id, blob)
    },
    async get(id) {
      return kept.get(id) ?? null
    },
    async drop(ids) {
      for (const id of ids) kept.delete(id)
    }
  }
}

/**
 * The store: put(id, blob), get(id) (the blob, or null when it is gone) and drop(ids). A call
 * that IndexedDB refuses falls back to memory for the rest of the page.
 */
export function attachmentBytes({ indexedDB = globalThis.indexedDB } = {}) {
  const memory = memoryStore()
  let database = indexedDB ? opened(indexedDB).catch(() => null) : Promise.resolve(null)
  const withStore = async (mode, work, fallback) => {
    const db = await database
    if (!db) return fallback()
    try {
      const transaction = db.transaction(STORE, mode)
      const end = finished(transaction)
      end.catch(() => {})
      const result = await work(transaction.objectStore(STORE))
      await end
      return result
    } catch {
      database = Promise.resolve(null)
      return fallback()
    }
  }
  return {
    put: (id, blob) => withStore('readwrite', store => done(store.put({ id, blob })), () => memory.put(id, blob)),
    get: id =>
      withStore(
        'readonly',
        async store => (await done(store.get(id)))?.blob ?? (await memory.get(id)),
        () => memory.get(id)
      ),
    drop: ids =>
      withStore(
        'readwrite',
        async store => {
          for (const id of ids) store.delete(id)
          await memory.drop(ids)
        },
        () => memory.drop(ids)
      )
  }
}

/** The page's one store, opened on first use. */
let shared = null
export const bytes = () => (shared ??= attachmentBytes())

/** A blob's `data:` URL, as a send carries it. */
export function dataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}
