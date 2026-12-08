import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { LIST_NEUTRAL, LIST_TOKENS, listColorToken } from '../src/theme/list-color.js'

test("Apple's list colors land on their namesakes in the host palette", () => {
  const cases = {
    '#FF3B30': '--rk-list-red',
    '#FF9500': '--rk-list-orange',
    '#FFCC00': '--rk-list-yellow',
    '#34C759': '--rk-list-green',
    '#5AC8FA': '--rk-list-cyan',
    '#007AFF': '--rk-list-blue',
    '#AF52DE': '--rk-list-purple'
  }
  for (const [color, token] of Object.entries(cases)) assert.equal(listColorToken(color), token, color)
})

test('colors the palette has no name for take the nearest one', () => {
  assert.equal(listColorToken('#FD8208'), '--rk-list-orange')
  assert.equal(listColorToken('#FF2D55'), '--rk-list-red')
  assert.equal(listColorToken('#A2845E'), '--rk-list-orange')
  assert.equal(listColorToken('#5856D6'), '--rk-list-blue')
  assert.equal(listColorToken('#FF1493'), '--rk-list-red', 'a hue just under 360 is near red, not purple')
})

test('gray, missing and unreadable colors get the neutral dot', () => {
  for (const color of ['#8E8E93', '#5B626A', '#000000', '#FFFFFF', null, undefined, '', 'blue', '#FFF', '#GGGGGG', '#007AFF80', 42]) {
    assert.equal(listColorToken(color), LIST_NEUTRAL, String(color))
  }
})

test('lowercase hex reads the same', () => {
  assert.equal(listColorToken('#ff9500'), listColorToken('#FF9500'))
})

test('every list token is defined in tokens.css', () => {
  const tokens = readFileSync(new URL('../src/theme/tokens.css', import.meta.url), 'utf8')
  for (const token of LIST_TOKENS) assert.match(tokens, new RegExp(`${token}:`), token)
})
