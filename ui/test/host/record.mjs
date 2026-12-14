// Refresh the 0.23.6 table first, then record only the rows Hermes 1.0.0 draws differently.
//
//   node test/host/record.mjs <0.23.6 checkout> [text to add ...]
//   node test/host/record.mjs --hermes-1 <1.0.0 checkout>
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

import { record, TABLE, TABLE_1_OVERRIDES, texts } from '../helpers/host-render.js'

const overrides = process.argv[2] === '--hermes-1'
const [source, ...added] = process.argv.slice(overrides ? 3 : 2)
if (!source || (overrides && added.length)) {
  console.error('usage: node test/host/record.mjs <0.23.6 checkout> [text to add ...]\n       node test/host/record.mjs --hermes-1 <1.0.0 checkout>')
  process.exit(2)
}
const list = [...new Set([...texts(), ...added])]
if (overrides) {
  const base = JSON.parse(readFileSync(TABLE, 'utf8'))
  assert.deepEqual(list, Object.keys(base), 'Refresh the 0.23.6 table first')
  const changed = Object.entries(record(source, list)).filter(([text, row]) => !isDeepStrictEqual(base[text], row))
  assert.ok(changed.length, 'No differences from the 0.23.6 table. Check the Hermes checkout.')
  writeFileSync(TABLE_1_OVERRIDES, `${JSON.stringify(Object.fromEntries(changed), null, 2)}\n`)
} else {
  writeFileSync(TABLE, `${JSON.stringify(record(source, list), null, 2)}\n`)
}
