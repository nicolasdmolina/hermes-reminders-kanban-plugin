// Result files (spec #155, ticket 172): the files a finished result names, listed just above
// Accept. Each row is the file's type tile, name and size; Preview shows text, Markdown and images
// inline, read by task, run and index (never by path); Open launches it, offered only on the Mac
// that has it. Rows and wording come from lib/result-files.js.
import { Button, Codicon } from '@hermes/plugin-sdk'
import { useState } from 'react'

import { OPEN_FAILED, previewBody, previewFailure, previewPath, resultFileRows } from '../lib/result-files.js'
import { FilePreview } from './FilePreview.jsx'

/** attention: the feed's attention for this task. resultRun: the result on screen. openFile(path)
 *  → Promise<boolean>: given only to a Desktop on the Mac that has the files (filesHere). */
export function ResultFiles({ api, attention, openFile = null, resultRun, taskId }) {
  // Indexes the preview route said were gone since the feed was read.
  const [missing, setMissing] = useState([])
  // { index, body }: the one preview open; body is null while it loads.
  const [shown, setShown] = useState(null)
  const [notice, setNotice] = useState(null)
  const rows = resultFileRows(attention, { here: Boolean(openFile), resultRun, missing })
  if (!rows.length) return null
  const runId = attention.run_id

  const preview = async index => {
    setNotice(null)
    if (shown?.index === index) return setShown(null)
    setShown({ index, body: null })
    let body
    try {
      body = previewBody(await api.get(previewPath(taskId, runId, index)), rows.find(row => row.index === index)?.name)
    } catch (error) {
      body = previewFailure(error)
      if (!body) return
    }
    if (body.missing) setMissing(list => [...list, index])
    setShown(current => (current?.index === index ? { index, body } : current))
  }

  const open = async row => {
    setNotice(null)
    const done = await Promise.resolve(openFile(row.path)).catch(() => false)
    if (!done) setNotice({ index: row.index, text: OPEN_FAILED })
  }

  return (
    <ul aria-label="Files" className="rk-files">
      {rows.map(row => {
        const panel = `rk-file-preview-${runId}-${row.index}`
        const expanded = shown?.index === row.index
        return (
          <li className="rk-file" data-missing={row.missing || undefined} key={row.index}>
            <div className="rk-file-row">
              <span aria-hidden="true" className="rk-file-tile">
                {row.badge}
              </span>
              <span className="rk-file-text">
                <span className="rk-file-name" dir="auto" title={row.path ?? row.name}>
                  {row.name}
                </span>
                <span className="rk-file-meta">{[row.missing ? 'Missing' : row.size, row.where].filter(Boolean).join(' · ')}</span>
              </span>
              {row.preview && (
                <Button aria-controls={expanded ? panel : undefined} aria-expanded={expanded} onClick={() => void preview(row.index)} size="xs" variant="ghost">
                  {expanded ? 'Hide preview' : 'Preview'}
                </Button>
              )}
              {row.open && (
                <Button aria-label={`Open ${row.name}`} onClick={() => void open(row)} size="xs" variant="ghost">
                  Open
                </Button>
              )}
            </div>
            {notice?.index === row.index && (
              <p className="rk-composer-note" data-tone="danger" role="alert">
                <Codicon name="warning" size="0.75rem" />
                {notice.text}
              </p>
            )}
            {expanded && !row.missing && <FilePreview body={shown.body} id={panel} name={row.name} />}
            {expanded && row.missing && (
              <p className="rk-composer-note" role="status">
                {previewBody({ status: 'missing' }).text}
              </p>
            )}
          </li>
        )
      })}
    </ul>
  )
}
