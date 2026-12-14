// The regular Hermes chat composer's own words (apps/desktop/src/i18n: t.composer, t.common), read
// through the host so the popup's composer says what the chat's does, in the person's language.
// Each has the host's exact English beside it, for a Hermes that lacks the key and for the
// browser page, which has no host strings.
import { useI18n } from '@hermes/plugin-sdk'

const ENGLISH = {
  queued: count => `${count} Queued`,
  queueEdit: 'Edit',
  queueDelete: 'Delete',
  queueSteer: 'Steer — redirect the live turn now',
  queueExpand: 'Expand',
  queueCollapse: 'Collapse',
  editingInComposer: 'Editing in composer',
  editingQueuedInComposer: 'Editing queued turn in composer',
  queueMessage: 'Queue message',
  redirect: 'Redirect the current run',
  steer: 'Steer the current run',
  send: 'Send',
  stop: 'Stop',
  // The "+" menu, the pills over the field and the drop sheet (ticket 07).
  attachLabel: 'Attach',
  files: 'Files…',
  images: 'Images…',
  pasteImage: 'Paste image',
  dropFiles: 'Drop files to attach',
  previewLabel: label => `Preview ${label}`,
  previewUnavailable: 'Preview unavailable',
  removeAttachment: label => `Remove ${label}`,
  lookupLoading: 'Looking up…',
  lookupNoMatches: 'No matches.',
  lookupTry: 'Try'
}

// The host's t.desktop strings the paste reads.
const DESKTOP = {
  noClipboardImage: 'No image found in clipboard',
  clipboardPasteFailed: 'Clipboard paste failed'
}

/**
 * The composer's words: { queued(count), queueEdit, …, send, stop, cancel, save }, and the "+"
 * button's name, which the host writes in its chat bar rather than its strings ('Add context').
 */
export function useComposerCopy() {
  const { t } = useI18n()
  const copy = { cancel: t?.common?.cancel ?? 'Cancel', save: t?.common?.save ?? 'Save', addContext: 'Add context' }
  for (const [name, english] of Object.entries(ENGLISH)) {
    const hosted = t?.composer?.[name]
    copy[name] = typeof hosted === typeof english ? hosted : english
  }
  for (const [name, english] of Object.entries(DESKTOP)) {
    const hosted = t?.desktop?.[name]
    copy[name] = typeof hosted === 'string' ? hosted : english
  }
  return copy
}
