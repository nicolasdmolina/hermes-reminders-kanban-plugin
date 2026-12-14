// What Hermes Desktop's own renderer draws for a message text, for fixtures/host-markdown.json:
// the table tests draw from in place of the host (helpers/host-markdown.jsx). `record` asks a
// Hermes checkout (test/host/render-host.mjs); `normal` keeps what a reader of the page can tell
// apart (tags, link and media targets, titles, data marks) and drops the styling.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const TABLE = path.join(HERE, '../fixtures/host-markdown.json')
export const TABLE_1_OVERRIDES = path.join(HERE, '../fixtures/host-markdown-1.json')
const CASES = path.join(HERE, '../fixtures/chat-file-spans.json')
// The table writes a file link's key KEY, and its two halves KEYA and KEYB.
const KEY = '0123456789abcdef'
const keyed = text => text.replaceAll('KEYA', KEY.slice(0, 8)).replaceAll('KEYB', KEY.slice(8)).replaceAll('KEY', KEY)
const KEPT = new Set(['alt', 'aria-label', 'controls', 'data', 'href', 'poster', 'src', 'srcdoc', 'srcset', 'target', 'title', 'type'])

/** The HTML with every attribute a test does not read dropped, and each icon emptied. */
export function normal(html) {
  const { document } = new JSDOM(`<body>${html}</body>`).window
  for (const element of document.body.querySelectorAll('*')) {
    if (element.closest('svg') && element.tagName.toLowerCase() !== 'svg') {
      element.remove()
      continue
    }
    for (const { name } of [...element.attributes]) if (!KEPT.has(name) && !name.startsWith('data-')) element.removeAttribute(name)
  }
  return document.body.innerHTML.replaceAll(KEY, 'KEY')
}

/** Every text the table must hold: its own, and each shared message as written and as linked. */
export function texts() {
  const shared = JSON.parse(readFileSync(CASES, 'utf8')).flatMap(message => [message.text, message.linked]).filter(text => typeof text === 'string')
  return [...new Set([...Object.keys(JSON.parse(readFileSync(TABLE, 'utf8'))), ...shared])]
}

/** { text: { active, previewOnly } } as the Hermes checkout at `source` draws each text. */
export function record(source, list = texts()) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'rk-host-table-'))
  try {
    const cases = list.flatMap(text => [false, true].map(previewOnly => ({ text: keyed(text), previewOnly })))
    writeFileSync(path.join(scratch, 'cases.json'), JSON.stringify(cases))
    execFileSync(process.execPath, [path.join(HERE, '../host/render-host.mjs'), source, path.join(scratch, 'cases.json'), path.join(scratch, 'out.json')], { stdio: ['ignore', 'ignore', 'inherit'] })
    const drawn = JSON.parse(readFileSync(path.join(scratch, 'out.json'), 'utf8'))
    return Object.fromEntries(list.map((text, at) => [text, { active: normal(drawn[at * 2].html), previewOnly: normal(drawn[at * 2 + 1].html) }]))
  } finally {
    rmSync(scratch, { force: true, recursive: true })
  }
}
