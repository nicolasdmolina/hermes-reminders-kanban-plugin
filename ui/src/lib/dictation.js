// Dictation in the task popup's box (task chat parity, ticket 10): the regular Hermes chat's mic
// (apps/desktop/src/app/chat/composer: voice-fan.tsx, voice-activity.tsx, hooks/use-mic-recorder.ts
// and use-voice-recorder.ts), read as pure decisions so they are tested without a browser or a
// microphone. task-link/Dictation.jsx carries them out.

/** What a recording is kept as, the first one this runtime can make (the host's order). */
export const RECORDING_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/ogg', 'audio/wav']

/** isSupported: MediaRecorder.isTypeSupported. '' lets the recorder choose. */
export const recordingType = isSupported => RECORDING_TYPES.find(type => isSupported(type)) ?? ''

// The host composer's default longest take (composer/index.tsx, maxRecordingSeconds), and its cap.
export const LONGEST_TAKE = 120
export const takeSeconds = (seconds = LONGEST_TAKE) => Math.max(1, Math.min(Math.trunc(seconds) || LONGEST_TAKE, 600))

/** The strip's clock: m:ss. */
export function elapsedLabel(seconds) {
  const whole = Math.max(0, Math.floor(seconds || 0))
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

// The level bars' weights, middle tallest (VoiceLevelBars).
export const BAR_WEIGHTS = [0.5, 0.78, 1, 0.78, 0.5]

/** Each bar's height as a fraction of the strip's meter: resting while transcribing. */
export const barHeights = (level, active) => BAR_WEIGHTS.map(weight => (active ? 0.25 + Math.min(0.68, Math.max(0, Math.min(level || 0, 1)) * weight) : 0.25))

/** A meter reading from time-domain samples (0..255, 128 silent): their loudness, 0..1. */
export function levelOf(samples) {
  if (!samples?.length) return 0
  let sum = 0
  for (const sample of samples) {
    const centered = (sample - 128) / 128
    sum += centered * centered
  }
  return Math.min(1, Math.sqrt(sum / samples.length) * 4)
}

/**
 * The host's words for a microphone that did not start (micError): the key in the voice copy.
 * A DOMException's name says which; any other error keeps its own message, so a problem that is
 * not the microphone's is never called one.
 */
export function micProblem(error) {
  const name = error?.name ?? ''
  if (name === 'NotAllowedError' || name === 'SecurityError') return { key: 'microphonePermissionDenied' }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return { key: 'noMicrophone' }
  if (name === 'NotReadableError' || name === 'TrackStartError') return { key: 'microphoneInUse' }
  if (name === 'OverconstrainedError') return { key: 'microphoneConstraintsUnsupported' }
  if (name === 'NotSupportedError') return { key: 'microphoneUnsupported' }
  if (typeof DOMException !== 'undefined' && error instanceof DOMException) return { key: 'microphoneStartFailed' }
  if (error instanceof Error && error.message) return { message: error.message }
  return { key: 'microphoneStartFailed' }
}

/**
 * Hermes' answer to a recording (reminders_kanban/api/chat-voice-contract.md) as what the box
 * does: { words } go into the box, { silent } is the host's "No speech detected", { failed }
 * says Hermes' reason, { unavailable } is the host's "Voice unavailable".
 */
export function heard(answer, error = null) {
  if (error) return { failed: null }
  if (answer?.status === 'ok') {
    const words = typeof answer.transcript === 'string' ? answer.transcript.trim() : ''
    return words ? { words } : { silent: true }
  }
  if (answer?.status === 'failed' || answer?.status === 'too_large') return { failed: typeof answer.message === 'string' ? answer.message : null }
  if (answer?.status === 'unavailable' && answer.message) return { failed: answer.message }
  return { unavailable: true }
}

/** The box with dictated words added as the host adds them: after what is there, on a new line. */
export function withWords(text, words) {
  const base = text ?? ''
  return `${base}${base && !base.endsWith('\n') ? '\n' : ''}${words}`
}

/**
 * The mic button for the phase (idle, opening, recording, transcribing): its name, its glyph
 * (mic, stop or spinner), and whether it is lit and pressable.
 */
export function micButton(phase, copy) {
  if (phase === 'recording') return { label: copy.stopDictation, glyph: 'check', active: true, disabled: false }
  if (phase === 'transcribing') return { label: copy.transcribingDictation, glyph: 'spinner', active: true, disabled: true }
  return { label: copy.voiceDictation, glyph: 'mic', active: phase === 'opening', disabled: phase === 'opening' }
}

// The host's English for the voice words (t.composer, t.notifications.voice).
export const VOICE_ENGLISH = {
  voiceDictation: 'Voice dictation',
  stopDictation: 'Stop dictation',
  transcribingDictation: 'Transcribing dictation',
  dictating: 'Dictating',
  transcribing: 'Transcribing'
}
export const VOICE_NOTICES = {
  microphoneAccessDenied: 'Microphone access denied.',
  microphoneConstraintsUnsupported: 'Microphone constraints are not supported by this device.',
  microphoneInUse: 'Microphone is already in use by another app.',
  microphoneNeedsHttps: 'The microphone needs a secure connection. Open the Webapp over HTTPS, or through an SSH tunnel to 127.0.0.1, to use it.',
  microphonePermissionDenied: 'Microphone permission was denied.',
  microphoneStartFailed: 'Could not start microphone recording.',
  microphoneUnsupported: 'This runtime does not support microphone recording.',
  noMicrophone: 'No microphone was found.',
  noSpeechDetected: 'No speech detected',
  recordingFailed: 'Voice recording failed',
  transcriptionFailed: 'Voice transcription failed',
  transcriptionUnavailable: 'Voice transcription is not available yet.',
  tryRecordingAgain: 'Try recording again.',
  unavailable: 'Voice unavailable'
}
