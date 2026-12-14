// Message text drawn as Hermes Desktop draws it, for tests that must see what the host would do
// with a link. Nothing parses Markdown here: fixtures/host-markdown.json holds, for every text
// these tests draw, what Desktop's own renderer gave for it (MessageTextContent, both as an
// active message and with `previewOnly`), styling dropped. test/host/record.mjs writes the table
// from a Hermes checkout and test/host-renderer.test.js holds it to one, so a text the table
// lacks throws here and a new case is recorded, never written by hand.
// A file link's key is written KEY there (its two halves KEYA and KEYB).
import { useEffect, useRef } from 'react'

import HTML from '../fixtures/host-markdown.json'

function drawn(text, previewOnly) {
  const keys = [...new Set(Array.from(text.matchAll(/#rk-file-([0-9a-f]{16})-/g), found => found[1]))]
  if (keys.length > 1) throw new Error(`more than one file link key in: ${JSON.stringify(text)}`)
  const [key] = keys
  const written = key ? text.replaceAll(key, 'KEY').replaceAll(key.slice(0, 8), 'KEYA').replaceAll(key.slice(8), 'KEYB') : text
  const html = HTML[written]?.[previewOnly ? 'previewOnly' : 'active']
  if (html == null) throw new Error(`test/fixtures/host-markdown.json has no HTML for: ${JSON.stringify(written)} (node test/host/record.mjs <Hermes checkout> adds it)`)
  return key ? html.replaceAll('#rk-file-KEY-', `#rk-file-${key}-`) : html
}

export const hostMarkdown = (text, previewOnly = false) => drawn(String(text ?? ''), previewOnly)

/** The host's renderer. Desktop draws a file card and a local picture after its first paint; a
 *  test that needs that sets `globalThis.hostLate(text, previewOnly)` to give `{ html, when }`,
 *  and the HTML is swapped in when the test calls what `when` was handed. */
export function MessageTextContent({ previewOnly = false, text }) {
  const ref = useRef(null)
  useEffect(() => {
    const late = globalThis.hostLate?.(text, previewOnly)
    late?.when(() => ref.current && (ref.current.innerHTML = late.html))
  }, [previewOnly, text])
  // Drawn afresh when its links go off, as the host draws with other parts then.
  return <div data-preview-only={previewOnly || undefined} dangerouslySetInnerHTML={{ __html: hostMarkdown(text, previewOnly) }} key={String(previewOnly)} ref={ref} />
}
