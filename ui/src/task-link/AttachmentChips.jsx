// What went with a message from the box (ticket 07), where the queue (QueueSection.jsx) and the
// chat (ChatPreview.jsx) list it: a quiet chip per file. Styles: task-link.css
// (.rk-attachment-chips).
import { Codicon } from '@hermes/plugin-sdk'

/**
 * What went with a message, where the queue and the chat list it: a chip per file by its name,
 * then the pictures. items: [{ kind, name? }] (Hermes names its stored pictures itself, so one
 * from the server has none and reads "Image").
 */
export function AttachmentChips({ items }) {
  if (!items?.length) return null
  return (
    <ul aria-label="Attachments" className="rk-attachment-chips">
      {items.map((item, index) => (
        <li className="rk-attachment-chip" data-kind={item.kind} key={index}>
          <Codicon name={item.kind === 'image' ? 'file-media' : 'file'} size="0.75rem" />
          <span className="rk-attachment-name">{item.name ?? 'Image'}</span>
        </li>
      ))}
    </ul>
  )
}
