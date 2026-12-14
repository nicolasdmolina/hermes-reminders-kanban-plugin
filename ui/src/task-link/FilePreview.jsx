// One file's preview, shared by a result's files (ResultFiles.jsx) and the files a chat message
// names (MessageFiles.jsx): Markdown as the chat draws it, text as it is, an image, a PDF (the
// box's own files, Attachments.jsx: only ever a local copy typed application/pdf whose first
// bytes are a PDF's), or a line saying why there is none. `body` comes from lib/result-files.js previewBody; null while it loads.
// A file's Markdown is always drawn with the host's own links, images and file cards off
// (MessageTextContent's previewOnly): a file can say anything, and the host's card and pane for a
// link to another file would open behind the dialog. No caller can turn that on. `alt`: what a
// picture shows, when the message said (lib/chat-files.js pictureAlt); its name otherwise.
import { MessageTextContent } from '@hermes/plugin-sdk'

export function FilePreview({ alt = null, body, id, name }) {
  return (
    <div aria-busy={!body || undefined} aria-label={`Preview of ${name}`} className="rk-file-preview" id={id} role="region" tabIndex={-1}>
      <PreviewBody alt={alt} body={body} />
    </div>
  )
}

function PreviewBody({ alt, body }) {
  if (!body) return <p className="rk-file-wait">Loading preview…</p>
  if (body.kind === 'image') return <img alt={alt ?? body.alt} className="rk-file-image" src={body.src} />
  if (body.kind === 'pdf') return <iframe className="rk-file-pdf" src={body.src} title={body.title} />
  if (body.kind === 'markdown') return <MessageTextContent media={false} previewOnly text={body.text} />
  if (body.kind === 'text') return <pre className="rk-file-text-body">{body.text}</pre>
  return <p className="rk-file-wait">{body.text}</p>
}
