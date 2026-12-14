// Dictation in the task popup's box (task chat parity, ticket 10), as the regular Hermes chat
// dictates: the mic in the box's controls records, its strip over the field says Dictating with
// the time and the level, a second press stops, and Hermes' words go into the box after what is
// there (lib/dictation.js). Escape while recording or transcribing drops the take and keeps the
// box as it was; Hermes' late words then go nowhere.
// The mic shows only where Hermes can transcribe in the task's profile (its speech to text on,
// with a provider that runs on this host), asked as the popup opens and again on each press,
// before the microphone is asked for. The microphone opens only on a press, through the host's
// own permission check (window.hermesDesktop.requestMicrophoneAccess) and then the browser's; it
// closes when the take ends, is dropped, or the popup closes. A take dropped or closed while it
// is encoded sends nothing. The words are Hermes' own transcription, in the task's profile
// (reminders_kanban/api/chat-voice-contract.md). Problems are the host's notices, in its words;
// the browser page, which has no host, shows them as the box's note (onProblem).
import * as sdk from '@hermes/plugin-sdk'
import { Codicon, Tip, useI18n } from '@hermes/plugin-sdk'
import { useEffect, useRef, useState } from 'react'

import { barHeights, elapsedLabel, heard, levelOf, micButton, micProblem, recordingType, takeSeconds, VOICE_ENGLISH, VOICE_NOTICES } from '../lib/dictation.js'
import { SupersededError } from '../lib/state.js'
import { transcribePath, voicePath } from '../lib/task-link.js'

/** The host's words (t.composer, t.notifications.voice), with its English where one is missing. */
function useVoiceCopy() {
  const { t } = useI18n()
  const copy = {}
  for (const [name, english] of Object.entries(VOICE_ENGLISH)) copy[name] = typeof t?.composer?.[name] === 'string' ? t.composer[name] : english
  for (const [name, english] of Object.entries(VOICE_NOTICES)) copy[name] = typeof t?.notifications?.voice?.[name] === 'string' ? t.notifications.voice[name] : english
  return copy
}

/** The meter's reading, outside React: only the bars listen, never the box. */
function levelStore() {
  const listeners = new Set()
  let value = 0
  return {
    get: () => value,
    set(next) {
      if (next === value) return
      value = next
      for (const listener of listeners) listener(next)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}

const recordingAs = (data, type) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(new Blob(data, { type }))
  })

/**
 * One dictation at a time for the box. onWords: puts Hermes' words in the box. refocus: the caret
 * back to the box. onProblem: where a host has no notices, says one in the box's note. chat: the
 * task's chat (its id): a take under way is dropped when another chat replaces it, never when a
 * read of the same one lands. target: what the words are for (null: the draft; else the waiting
 * message open in the box): a take is dropped when that goes, and its words land only there.
 * Returns { phase (idle, opening, recording, transcribing), ready (Hermes can transcribe here:
 * true, false, or null until it says), seconds, level, copy, toggle, cancel }.
 */
export function useDictation({ api, dest, chat = null, target = null, onWords, onProblem, refocus }) {
  const copy = useVoiceCopy()
  const [phase, setPhase] = useState('idle')
  const [ready, setReady] = useState(null)
  const [seconds, setSeconds] = useState(0)
  const [level] = useState(levelStore)
  // The take under way: { stream, recorder, type, data, context, frame, tick, cap }. A take that
  // is no longer this one acts on nothing (a dropped take's late answer, or a closed popup).
  const take = useRef(null)
  const said = useRef({ onWords, onProblem, refocus, copy, target })
  said.current = { onWords, onProblem, refocus, copy, target }
  // The last ask of whether Hermes can transcribe: only its answer shows or hides the mic.
  const asking = useRef(0)
  const alive = useRef(true)
  useEffect(() => () => void (alive.current = false), [])

  /** Asks Hermes whether it can transcribe in the task's profile, and shows or hides the mic. */
  const check = async () => {
    const asked = ++asking.current
    let answer = null
    try {
      answer = await api.get(voicePath(dest))
    } catch {
      // No answer: no mic, as when Hermes says it cannot.
    }
    const can = answer?.status === 'ready'
    if (alive.current && asked === asking.current) setReady(can)
    return can
  }
  useEffect(() => {
    void check()
  }, [dest.profile]) // eslint-disable-line react-hooks/exhaustive-deps

  const tell = (kind, title, message) => {
    if (sdk.host?.notify) return void sdk.host.notify({ kind, title, ...(message ? { message } : {}) })
    said.current.onProblem?.(message ? `${title}. ${message}` : title)
  }

  const release = now => {
    clearInterval(now.tick)
    clearTimeout(now.cap)
    cancelAnimationFrame(now.frame)
    now.stream?.getTracks().forEach(track => track.stop())
    void now.context?.close?.().catch(() => {})
    if (now.recorder) now.recorder.ondataavailable = now.recorder.onerror = null
    level.set(0)
  }
  const finish = now => {
    release(now)
    if (take.current !== now) return
    take.current = null
    setPhase('idle')
  }

  const meter = now => {
    const Context = window.AudioContext || window.webkitAudioContext
    if (!Context) return
    try {
      const context = new Context()
      const analyser = context.createAnalyser()
      analyser.fftSize = 512
      context.createMediaStreamSource(now.stream).connect(analyser)
      const samples = new Uint8Array(analyser.fftSize)
      now.context = context
      void context.resume?.().catch(() => {})
      const read = () => {
        analyser.getByteTimeDomainData(samples)
        level.set(levelOf(samples))
        now.frame = requestAnimationFrame(read)
      }
      read()
    } catch {
      // The bars rest; the take goes on.
    }
  }

  const start = async () => {
    if (take.current) return
    const now = { data: [], target: said.current.target }
    take.current = now
    setPhase('opening')
    const current = () => take.current === now
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') throw { key: window.isSecureContext === false ? 'microphoneNeedsHttps' : 'microphoneUnsupported' }
      // Asked again before the microphone: speech to text turned off since the mic showed
      // opens nothing, and the mic goes.
      const can = await check()
      if (!current()) return
      if (!can) {
        finish(now)
        return tell('warning', said.current.copy.unavailable, said.current.copy.transcriptionUnavailable)
      }
      const permitted = await window.hermesDesktop?.requestMicrophoneAccess?.()
      if (!current()) return
      if (permitted === false) throw { key: 'microphoneAccessDenied' }
      try {
        now.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
      } catch (error) {
        throw micProblem(error)
      }
      if (!current()) return release(now)
      const type = recordingType(type => MediaRecorder.isTypeSupported?.(type) ?? false)
      try {
        now.recorder = new MediaRecorder(now.stream, type ? { mimeType: type } : undefined)
      } catch (error) {
        throw micProblem(error)
      }
      now.type = now.recorder.mimeType || type || 'audio/webm'
      now.recorder.ondataavailable = event => event.data?.size && now.data.push(event.data)
      now.recorder.onerror = event => {
        if (!current()) return
        const problem = micProblem(event.error)
        finish(now)
        tell('error', said.current.copy.recordingFailed, problem.message ?? said.current.copy[problem.key])
      }
      meter(now)
      try {
        now.recorder.start()
      } catch (error) {
        throw micProblem(error)
      }
      const began = Date.now()
      setSeconds(0)
      setPhase('recording')
      now.tick = setInterval(() => setSeconds((Date.now() - began) / 1000), 250)
      now.cap = setTimeout(() => void stop(), takeSeconds() * 1000)
    } catch (error) {
      if (!current()) return
      finish(now)
      // Each step throws the host's reading of its own failure ({ key } or { message }).
      const problem = error instanceof Error ? micProblem(error) : error
      tell('error', said.current.copy.recordingFailed, problem?.message ?? said.current.copy[problem?.key ?? 'microphoneStartFailed'])
    }
  }

  const stop = async () => {
    const now = take.current
    if (!now?.recorder || now.stopping) return
    now.stopping = true
    clearInterval(now.tick)
    clearTimeout(now.cap)
    await new Promise(resolve => {
      now.recorder.onstop = resolve
      if (now.recorder.state === 'inactive') resolve()
      else now.recorder.stop()
    })
    if (take.current !== now) return
    release(now)
    if (!now.data.length) return finish(now)
    setPhase('transcribing')
    let answer = null
    let failure = null
    try {
      const recording = await recordingAs(now.data, now.type)
      // Dropped, or the popup closed, while it was encoded: nothing goes out.
      if (take.current !== now) return
      answer = await api.post(transcribePath(dest), { data_url: recording, mime_type: now.type })
    } catch (error) {
      failure = error
    }
    if (take.current !== now) return
    finish(now)
    // What the words were for is gone (an edit ended): they go nowhere.
    if (failure instanceof SupersededError || now.target !== said.current.target) return
    const { copy } = said.current
    const outcome = heard(answer, failure)
    if (outcome.words) said.current.onWords(outcome.words)
    else if (outcome.silent) tell('warning', copy.noSpeechDetected, copy.tryRecordingAgain)
    else if (outcome.unavailable) {
      tell('warning', copy.unavailable, copy.transcriptionUnavailable)
      void check()
    } else tell('error', copy.transcriptionFailed, outcome.failed)
    said.current.refocus()
  }

  /** Drops the take, recording or transcribing: nothing more is sent, Hermes' late words go
   *  nowhere, and the box keeps what it holds. */
  const cancel = () => {
    const now = take.current
    if (!now) return
    // No longer the take first, so nothing it is waiting on acts when it answers.
    finish(now)
    if (now.recorder && now.recorder.state !== 'inactive') {
      try {
        now.recorder.stop()
      } catch {
        // Already stopping: its data goes nowhere.
      }
    }
  }
  useEffect(() => () => cancel(), []) // eslint-disable-line react-hooks/exhaustive-deps
  // Another chat replaced the task's (a read names a new one): the take was for the one before.
  const chatSeen = useRef(chat)
  useEffect(() => {
    if (chat == null) return
    if (chatSeen.current != null && chatSeen.current !== chat) cancel()
    chatSeen.current = chat
  }, [chat]) // eslint-disable-line react-hooks/exhaustive-deps
  // What the take was for went (an edit ended, or another opened): the take goes with it.
  useEffect(() => {
    if (take.current && take.current.target !== target) cancel()
  }, [target]) // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = () => {
    if (phase === 'idle') void start()
    else if (phase === 'recording') void stop()
  }
  return { phase, ready, seconds, level, copy, toggle, cancel }
}

/** The mic, in the box's controls after the pills: dictates, then stops; a spinner while Hermes
 *  transcribes. None where Hermes cannot transcribe, as nothing could come of a take. */
export function MicButton({ dictation, disabled = false }) {
  if (!dictation.ready && dictation.phase === 'idle') return null
  const button = micButton(dictation.phase, dictation.copy)
  return (
    <Tip label={button.label} side="top">
      <button
        aria-label={button.label}
        aria-pressed={button.active}
        className={`rk-mic ${sdk.GHOST_ICON_BTN ?? ''}`}
        data-active={button.active ? '' : undefined}
        disabled={disabled || button.disabled}
        onClick={dictation.toggle}
        onMouseDown={event => event.preventDefault()}
        type="button"
      >
        <Codicon name={button.glyph === 'spinner' ? 'loading' : button.glyph} size="0.875rem" spinning={button.glyph === 'spinner'} />
      </button>
    </Tip>
  )
}

function LevelBars({ active, level }) {
  const [now, setNow] = useState(level.get)
  useEffect(() => level.subscribe(setNow), [level])
  return (
    <span aria-hidden className="rk-voice-bars" data-active={active ? '' : undefined}>
      {barHeights(now, active).map((height, at) => (
        <span className="rk-voice-bar" key={at} style={{ height: `${height * 100}%` }} />
      ))}
    </span>
  )
}

/** The strip over the field while dictating: Dictating or Transcribing, the time, the level. */
export function VoiceStrip({ dictation }) {
  if (dictation.phase !== 'recording' && dictation.phase !== 'transcribing') return null
  const recording = dictation.phase === 'recording'
  return (
    <div aria-live="polite" className="rk-voice" data-phase={dictation.phase} role="status">
      <span className="rk-voice-mark">{recording ? <Codicon name="mic" size="0.75rem" /> : <Codicon name="loading" size="0.75rem" spinning />}</span>
      <span className="rk-voice-words">
        <span className="rk-voice-title">{recording ? dictation.copy.dictating : dictation.copy.transcribing}</span>
        <span aria-hidden className="rk-voice-time">
          {elapsedLabel(dictation.seconds)}
        </span>
      </span>
      <LevelBars active={recording} level={dictation.level} />
    </div>
  )
}
