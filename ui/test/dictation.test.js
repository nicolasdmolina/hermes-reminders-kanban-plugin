import assert from 'node:assert/strict'
import { test } from 'node:test'

import { barHeights, elapsedLabel, heard, levelOf, micButton, micProblem, recordingType, takeSeconds, VOICE_ENGLISH, withWords } from '../src/lib/dictation.js'

test('a recording is kept in the first kind this runtime makes, in the host order; none lets the recorder choose', () => {
  assert.equal(recordingType(() => true), 'audio/webm;codecs=opus')
  assert.equal(recordingType(type => type === 'audio/mp4'), 'audio/mp4', 'Safari')
  assert.equal(recordingType(() => false), '')
})

test('a take lasts the host default, never under a second or past ten minutes', () => {
  assert.equal(takeSeconds(), 120)
  assert.equal(takeSeconds(0), 120)
  assert.equal(takeSeconds(0.4), 120)
  assert.equal(takeSeconds(30.9), 30)
  assert.equal(takeSeconds(9000), 600)
  assert.equal(takeSeconds(-5), 1)
})

test('the strip shows the time as m:ss', () => {
  assert.equal(elapsedLabel(0), '0:00')
  assert.equal(elapsedLabel(9.8), '0:09')
  assert.equal(elapsedLabel(75), '1:15')
  assert.equal(elapsedLabel(undefined), '0:00')
  assert.equal(elapsedLabel(-3), '0:00')
})

test('the bars follow the voice, the middle tallest, and rest while Hermes transcribes', () => {
  assert.deepEqual(barHeights(0, true), [0.25, 0.25, 0.25, 0.25, 0.25])
  const half = barHeights(0.5, true)
  assert.ok(half[0] < half[1] && half[1] < half[2] && half[3] === half[1] && half[4] === half[0])
  const loud = barHeights(1, true)
  assert.equal(loud[2], 0.25 + 0.68, 'never past the strip')
  assert.deepEqual(barHeights(5, true), loud, 'a reading over the top is the top')
  assert.deepEqual(barHeights(1, false), [0.25, 0.25, 0.25, 0.25, 0.25])
})

test('a meter reading is the loudness of the samples, silence zero', () => {
  assert.equal(levelOf(new Uint8Array(64).fill(128)), 0)
  assert.equal(levelOf(new Uint8Array(0)), 0)
  assert.equal(levelOf(null), 0)
  const quiet = levelOf(Uint8Array.from({ length: 64 }, (_, at) => (at % 2 ? 136 : 120)))
  assert.ok(quiet > 0 && quiet < 0.5)
  assert.equal(levelOf(Uint8Array.from({ length: 64 }, (_, at) => (at % 2 ? 255 : 0))), 1)
})

test("a mic that does not start says the host's reason; a problem that is not the mic's keeps its own words", () => {
  const named = name => Object.assign(new Error('raw'), { name })
  assert.deepEqual(micProblem(named('NotAllowedError')), { key: 'microphonePermissionDenied' })
  assert.deepEqual(micProblem(named('SecurityError')), { key: 'microphonePermissionDenied' })
  assert.deepEqual(micProblem(named('NotFoundError')), { key: 'noMicrophone' })
  assert.deepEqual(micProblem(named('NotReadableError')), { key: 'microphoneInUse' })
  assert.deepEqual(micProblem(named('OverconstrainedError')), { key: 'microphoneConstraintsUnsupported' })
  assert.deepEqual(micProblem(named('NotSupportedError')), { key: 'microphoneUnsupported' })
  assert.deepEqual(micProblem(new DOMException('x', 'AbortError')), { key: 'microphoneStartFailed' })
  assert.deepEqual(micProblem(new Error('recorder broke')), { message: 'recorder broke' })
  assert.deepEqual(micProblem('?'), { key: 'microphoneStartFailed' })
})

test("Hermes' answer: words go in the box; silence, refusals and no transcription each say their own", () => {
  assert.deepEqual(heard({ status: 'ok', transcript: '  buy the blue paint \n' }), { words: 'buy the blue paint' })
  assert.deepEqual(heard({ status: 'ok', transcript: '   ' }), { silent: true })
  assert.deepEqual(heard({ status: 'ok' }), { silent: true })
  assert.deepEqual(heard({ status: 'failed', message: 'Audio recording is empty' }), { failed: 'Audio recording is empty' })
  assert.deepEqual(heard({ status: 'failed' }), { failed: null })
  assert.deepEqual(heard({ status: 'too_large', message: 'Audio recording is too large' }), { failed: 'Audio recording is too large' })
  assert.deepEqual(heard({ status: 'unavailable' }), { unavailable: true })
  assert.deepEqual(heard({ status: 'unavailable', message: 'No STT provider configured' }), { failed: 'No STT provider configured' })
  assert.deepEqual(heard(null, new Error('offline')), { failed: null })
  assert.deepEqual(heard({ status: 'something new' }), { unavailable: true })
})

test('dictated words go after what is in the box, on their own line, as the host adds them', () => {
  assert.equal(withWords('', 'hello'), 'hello')
  assert.equal(withWords(null, 'hello'), 'hello')
  assert.equal(withWords('first', 'hello'), 'first\nhello')
  assert.equal(withWords('first\n', 'hello'), 'first\nhello')
})

test('the mic is a mic, then Stop while it records, then a spinner nobody can press', () => {
  assert.deepEqual(micButton('idle', VOICE_ENGLISH), { label: 'Voice dictation', glyph: 'mic', active: false, disabled: false })
  assert.deepEqual(micButton('opening', VOICE_ENGLISH), { label: 'Voice dictation', glyph: 'mic', active: true, disabled: true })
  assert.deepEqual(micButton('recording', VOICE_ENGLISH), { label: 'Stop dictation', glyph: 'check', active: true, disabled: false })
  assert.deepEqual(micButton('transcribing', VOICE_ENGLISH), { label: 'Transcribing dictation', glyph: 'spinner', active: true, disabled: true })
})
